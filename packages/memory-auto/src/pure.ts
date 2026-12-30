/**
 * DSH memory plugin (adapted from the OpenCode memory plugin).
 *
 * Pure helpers only: prompt builders, transcript chunking, JSON repair and
 * entry validation. No I/O and no harness wiring — `plugin.ts` owns the hook
 * registration and `digest.ts` owns the LLM call and vault writes.
 */

import { readFile } from "node:fs/promises";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename, dirname, isAbsolute } from "node:path";

// ── Constants ────────────────────────────────────────────────────────────

export const MIN_OPENCODE_VERSION = "1.17.10";
export const MCP_UNREACHABLE =
  "> ⚠️ Memory server unreachable — search cannot be completed.";
const CHECKPOINT_MARKER = "[memory-checkpoint]";

/**
 * Entry types the vault's MCP server can store via `store_*` tools. The
 * extraction prompt is restricted to these so every produced entry has a
 * write path (no `idea`/`context`/`source` — those have no store tool).
 */
export const EXTRACTABLE_TYPES = ['decision', 'fact', 'learning', 'convention'] as const
export type ExtractableType = (typeof EXTRACTABLE_TYPES)[number]

/**
 * Shared entry vocabulary: one definition list, used by BOTH the internal
 * extraction prompt and the agent-facing checkpoint prompt. Keeping one source
 * stops the two from drifting, which is how the checkpoint prompt ended up
 * asking agents to write entries it never defined.
 */
const ENTRY_TYPE_GLOSS: Record<ExtractableType, string> = {
  decision: "architectural or design choices that were made",
  fact: "stable, verifiable statements about the project (versions, constraints)",
  learning: "non-obvious lessons, debugging insights, or solutions found",
  convention: "style rules, naming patterns, coding conventions agreed",
}

/** Content shape, quoted by both prompts. */
const ENTRY_CONTENT_RULE =
  "a single paragraph — no headings, no bullet lists, no markdown structure"

/**
 * What "notable" means, shared by both prompts. The extraction model is told
 * these rules; the agent writing checkpoints needs them just as much.
 */
const ENTRY_SELECTION_RULES = [
  "Skip trivia (greetings, \"ok\", \"thanks\", restating the request).",
  "Prefer fewer, high-signal entries over many weak ones.",
  "Do not record anything you cannot ground in this session's activity.",
] as const

/** Entry-type clauses as bullet lines, in EXTRACTABLE_TYPES order. */
function entryTypeBullets(): string[] {
  return EXTRACTABLE_TYPES.map((t) => `- **${t}**: ${ENTRY_TYPE_GLOSS[t]}.`)
}


// ── Version guard ────────────────────────────────────────────────────────

/** Compare two "x.y.z" semver strings. Returns negative/0/positive. */
function compareSemver(a: string, b: string): number {
  const [a1, a2, a3] = a.split(".").map((n) => parseInt(n, 10) || 0);
  const [b1, b2, b3] = b.split(".").map((n) => parseInt(n, 10) || 0);
  if (a1 !== b1) return a1 - b1;
  if (a2 !== b2) return a2 - b2;
  return (a3 || 0) - (b3 || 0);
}

export function isSupportedVersion(version: string): boolean {
  return compareSemver(version, MIN_OPENCODE_VERSION) >= 0;
}

// ── Project name resolution ──────────────────────────────────────────────

/**
 * Parse a `Memory project: <key>` declaration from AGENTS.md text.
 * The value after the delimiter is returned verbatim (no trimming): keys
 * must be canonical, so surrounding whitespace is a rejected key, not a typo
 * the parser silently repairs.
 */
export function parseMemoryProjectDeclaration(text: string): string | null {
  const m = text.match(/^[ \t]*Memory project:[ \t]*(.*)$/m);
  return m?.[1] ?? null;
}

/**
 * Vault root: config → `DSH_MEMORY_PATH` → `MEMORY_PATH` → `~/.memories`.
 * Relative config values resolve under the home dir; env values are used as-is.
 */
export function defaultVaultPath(config?: string): string {
  const cfg = (config ?? "").trim();
  if (cfg) return isAbsolute(cfg) ? cfg : join(homedir(), cfg);
  const env = process.env.DSH_MEMORY_PATH ?? process.env.MEMORY_PATH ?? "";
  if (env.trim()) return env.trim();
  return join(homedir(), ".memories");
}

/** One canonical vault project key, matching `store.py` byte for byte. */
export function isValidProjectKeySyntax(key: string): boolean {
  return typeof key === "string" && !/[\\\p{Cc}]/u.test(key)
    && key.split("/").every((part) => part && part !== "." && part !== ".."
      && !/^[A-Za-z]:|^\p{White_Space}|\p{White_Space}$/u.test(part));
}

/** True when `key` (nested `org/repo` supported) exists as a real directory under the vault. */
export function verifyProjectKey(vaultPath: string, key: string): boolean {
  if (!isValidProjectKeySyntax(key)) return false;
  // The configured vault root is trusted; its children must be real dirs.
  try {
    let current = vaultPath;
    if (!statSync(current).isDirectory()) return false;
    for (const segment of ["projects", ...key.split("/")]) {
      current = join(current, segment);
      if (!lstatSync(current).isDirectory()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Best-effort list of vault project keys (for actionable error messages). */
export function listVaultProjects(vaultPath: string): string[] {
  try {
    const projects = join(vaultPath, "projects");
    if (!lstatSync(projects).isDirectory()) return [];
    return readdirSync(projects, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

export interface ProjectResolution {
  key: string;
  source: "configured" | "agents" | "heuristic";
  verified: boolean;
  message: string;
}

/**
 * Resolve the vault project key for `cwd`.
 * Priority: explicit `configuredProject` > `Memory project:` in the closest
 * AGENTS.md walking up > legacy `resolveProjectName` heuristics.
 * The key is ALWAYS verified against the vault: an unverified key is returned
 * with `verified: false` and an actionable message (never silently create a
 * project on a typo — the caller must surface the message).
 */
export async function resolveProjectKey(
  cwd: string,
  opts: { vaultPath?: string; configuredProject?: string } = {},
): Promise<ProjectResolution> {
  const vaultPath = opts.vaultPath ?? defaultVaultPath();
  if (!cwd || !isAbsolute(cwd)) {
    return {
      key: "",
      source: "heuristic",
      verified: false,
      message: `working directory ${JSON.stringify(cwd)} is not an absolute path; capture blocked`,
    };
  }
  try {
    if (!statSync(cwd).isDirectory()) {
      return {
        key: "",
        source: "heuristic",
        verified: false,
        message: `working directory ${cwd} is not a directory; capture blocked`,
      };
    }
  } catch {
    return {
      key: "",
      source: "heuristic",
      verified: false,
      message: `working directory ${cwd} does not exist; capture blocked`,
    };
  }
  // Configured/declared values are never trimmed: the delimiter parser already
  // separates the declaration; whitespace in the value is part of the key.
  const configured = opts.configuredProject;
  if (configured !== undefined) {
    const verified = verifyProjectKey(vaultPath, configured);
    return {
      key: configured,
      source: "configured",
      verified,
      message: verified
        ? `project "${configured}" verified in vault`
        : `project "${configured}" is not in ${join(vaultPath, "projects")}; ` +
          `check spelling, or declare it with \`Memory project:\` in the closest AGENTS.md`,
    };
  }
  // Closest AGENTS.md walking up from cwd.
  let dir = cwd;
  for (;;) {
    const candidate = join(dir, "AGENTS.md");
    if (existsSync(candidate)) {
      try {
        const declared = parseMemoryProjectDeclaration(await readFile(candidate, "utf-8"));
        if (declared !== null) {
          const verified = verifyProjectKey(vaultPath, declared);
          return {
            key: declared,
            source: "agents",
            verified,
            message: verified
              ? `project "${declared}" from ${candidate}`
              : `AGENTS.md at ${candidate} declares "Memory project: ${declared}", ` +
                `which is not in ${join(vaultPath, "projects")}; check spelling or create it explicitly`,
          };
        }
      } catch {
        // unreadable AGENTS.md: keep walking up
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    // Only a real directory above the cwd may contribute an AGENTS.md.
    if (!existsSync(dir)) break;
    dir = parent;
  }
  const fallback = await resolveProjectName(cwd);
  const verified = verifyProjectKey(vaultPath, fallback);
  return {
    key: fallback,
    source: "heuristic",
    verified,
    message: verified
      ? `project "${fallback}" verified in vault`
      : `project "${fallback}" was inferred and is not in ${join(vaultPath, "projects")}; ` +
        `declare the key with \`Memory project:\` in the closest AGENTS.md ` +
        `(verified keys: ${listVaultProjects(vaultPath).slice(0, 10).join(", ") || "(none listed)"})`,
  };
}

/**
 * Resolve the project name from a working directory.
 * Priority:
 *   1. OpenSpec presence: if `openspec/` exists, use the basename.
 *   2. package.json -> name
 *   3. pyproject.toml -> [project] -> name
 *   4. README.md: first 5 lines, heading pattern `# <ProjectName>`
 *   5. Fallback: basename of working directory
 */
export async function resolveProjectName(cwd: string): Promise<string> {
  if (existsSync(join(cwd, "openspec"))) {
    return basename(cwd);
  }
  // package.json
  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, "utf-8"));
      if (typeof pkg.name === "string" && pkg.name.trim()) {
        return pkg.name.trim();
      }
    } catch {
      // ignore parse errors; try next strategy
    }
  }
  // pyproject.toml (minimal regex parse)
  const pyprojectPath = join(cwd, "pyproject.toml");
  if (existsSync(pyprojectPath)) {
    try {
      const text = await readFile(pyprojectPath, "utf-8");
      const m = text.match(/\[project\][^[]*?name\s*=\s*["']([^"']+)["']/);
      if (m) return m[1];
    } catch {
      // ignore
    }
  }
  // README.md heading
  const readmePath = join(cwd, "README.md");
  if (existsSync(readmePath)) {
    try {
      const text = await readFile(readmePath, "utf-8");
      const head = text.split("\n").slice(0, 5);
      for (const line of head) {
        const m = line.match(/^#\s+(.+)$/);
        if (m) return m[1].trim();
      }
    } catch {
      // ignore
    }
  }
  return basename(cwd);
}

// ── Checkpoint state ─────────────────────────────────────────────────────

export interface SessionState {
  project: string;
  hasActivity: boolean;
  checkpointDelivered: boolean;
  queuedCheckpoint: string | null;
}

export function createSessionState(project: string): SessionState {
  return {
    project,
    hasActivity: false,
    checkpointDelivered: false,
    queuedCheckpoint: null,
  };
}

/**
 * Build the checkpoint prompt body. Pure function — exported for testing.
 */
export function buildCheckpointPrompt(state: SessionState, activitySummary: string): string {
  return [
    `${CHECKPOINT_MARKER} End-of-session memory capture for project \`${state.project}\`.`,
    "",
    "Tracked activity:",
    activitySummary.trim() || "(none recorded)",
    "",
    "Write OKF entries for anything notable using the `store_*` MCP tools.",
    "Entry types:",
    ...entryTypeBullets(),
    "",
    `Set \`content\` to ${ENTRY_CONTENT_RULE}, and \`description\` to a one-sentence summary.`,
    "Tag with lowercase-kebab tags (at least one, e.g. architecture/python/testing).",
    ...ENTRY_SELECTION_RULES,
    "If nothing is notable, say so explicitly and exit.",
  ].join("\n");
}

/**
 * Decide whether to deliver a checkpoint on `session.idle`.
 * Returns the prompt to deliver, or null to skip.
 */
export function idleCheckpoint(
  state: SessionState,
  activitySummary: string,
): string | null {
  if (!state.hasActivity) return null;
  if (state.checkpointDelivered) return null;
  state.checkpointDelivered = true;
  return buildCheckpointPrompt(state, activitySummary);
}

/**
 * Decide whether to fire on `experimental.session.compacting`.
 * Per spec: always fires when activity exists, even if checkpoint was delivered.
 */
export function compactingCheckpoint(
  state: SessionState,
  activitySummary: string,
): string | null {
  if (!state.hasActivity) return null;
  return buildCheckpointPrompt(state, activitySummary);
}

// ── Git commit detection ─────────────────────────────────────────────────

const GIT_COMMIT_PATTERN = /git\s+commit\b/;

export function isGitCommit(command: string): boolean {
  return GIT_COMMIT_PATTERN.test(command);
}

export function buildCommitCheckpointPrompt(state: SessionState): string {
  return [
    `${CHECKPOINT_MARKER} Memory capture after \`git commit\` in project \`${state.project}\`.`,
    "",
    "Review the staged/committed changes and write OKF entries through the `store_*` MCP tools.",
    "Entry types:",
    ...entryTypeBullets(),
    "",
    `Set \`content\` to ${ENTRY_CONTENT_RULE}, and \`description\` to a one-sentence summary.`,
    "Tag with lowercase-kebab tags (at least one, e.g. architecture/python/testing).",
    ...ENTRY_SELECTION_RULES,
    "If nothing is notable, say so explicitly and exit.",
  ].join("\n");
}

// ── In-process session digest (ctx.llm) ──────────────────────────────────

/** One validated OKF entry ready to be stored through the vault server. */
export interface ValidEntry {
  entry_type: ExtractableType
  content: string
  description: string
  tags: string[]
  confidence: number
  openspec_change_id: string | null
  routing_conflict?: boolean
}

/** One `list_tags` catalog row (server is the canonical vocabulary). */
export interface TagCatalogEntry {
  name: string
  aliases?: string[]
}

/** Render catalog rows as prompt lines (`name (aka a, b)`); empty in, empty out. */
export function formatTagCatalog(tags: TagCatalogEntry[]): string {
  return tags
    .filter((t) => typeof t?.name === "string" && t.name.trim())
    .slice(0, 40)
    .map((t) => {
      const aliases = (t.aliases ?? []).filter((a) => typeof a === "string" && a.trim());
      return aliases.length > 0 ? `- ${t.name} (aka ${aliases.join(", ")})` : `- ${t.name}`;
    })
    .join("\n");
}

/** Optional vault context files to embed in the extraction prompt. */
export interface DigestContextFiles {
  criticalFacts?: string
  claude?: string
}

/**
 * Build the system + user messages for the in-process extraction call.
 * The system part instructs the model to return a JSON array restricted to
 * EXTRACTABLE_TYPES; the user part carries the transcript.
 */
export function buildExtractionPrompt(
  project: string,
  transcript: string,
  contextFiles: DigestContextFiles = {},
  tagCatalog: TagCatalogEntry[] = [],
  omissionNote = "",
): { system: string; user: string } {
  const sysParts: string[] = [
    'You are an assistant that extracts durable knowledge from a session transcript.',
  ]
  if (omissionNote.trim()) {
    sysParts.push(
      `Omission notice: ${omissionNote.trim()}`,
      'Do not assume the omitted parts contain nothing; extract only from what is visible here.',
    )
  }
  if (contextFiles.criticalFacts?.trim()) {
    sysParts.push(`Always-loaded context: CRITICAL_FACTS.md\n${contextFiles.criticalFacts.trim()}`)
  }
  if (contextFiles.claude?.trim()) {
    sysParts.push(`Always-loaded context: _CLAUDE.md\n${contextFiles.claude.trim()}`)
  }
  sysParts.push(
    `For the transcript of project \`${project}\`, identify:`,
    ...entryTypeBullets(),
    '',
    'Return a JSON array. Each element must have exactly:',
    `  - "entry_type": one of ${EXTRACTABLE_TYPES.map((t) => `"${t}"`).join(' | ')}`,
    `  - "content": ${ENTRY_CONTENT_RULE}`,
    '  - "description": a one-sentence summary of `content` (queryable)',
    '  - "tags": an array of lowercase-kebab tags (never empty if possible, at least 1 like architecture/python/testing)',
    '  - "confidence": a number 0.0-1.0',
    '  - "openspec_change_id": (optional) the change slug if the transcript names it',
    '',
    'Tagging: reuse known tags when they fit; coin a NEW lowercase-kebab tag for',
    'any concept no known tag covers. New tags need no approval — the vault',
    'server normalizes aliases and records newcomers centrally.',
  )
  const known = formatTagCatalog(tagCatalog);
  if (known) {
    sysParts.push('', 'Known tags (reuse on fit):', known);
  }
  sysParts.push(
    '',
    'Rules:',
    ...ENTRY_SELECTION_RULES.map((r) => `- ${r}`),
    '',
    'If an entry may belong to another independent privacy scope or its destination is uncertain, set routing_conflict: true. Do not guess another vault or silently discard the entry; capture will wait for user confirmation.',
    'Return only the JSON array. No prose, no markdown fences.',
  )
  return {
    system: sysParts.join('\n'),
    user: `Project: ${project}\n\nTranscript:\n---\n${transcript}\n---`,
  }
}

const CHUNK_SIZE = 25_000
const CHUNK_STEP = 24_000
const TRANSCRIPT_CAP = CHUNK_SIZE + 2 * CHUNK_STEP

/** Preserve the opening and latest work in at most three overlapping chunks. */
export function transcriptChunks(text: string): { chunks: string[]; omittedChars: number } {
  let omittedChars = 0
  if (text.length > TRANSCRIPT_CAP) {
    const marker = '\n\n[... middle of transcript omitted ...]\n\n'
    const keep = Math.floor((TRANSCRIPT_CAP - marker.length) / 2)
    omittedChars = text.length - 2 * keep
    text = `${text.slice(0, keep)}${marker}${text.slice(-keep)}`
  }
  if (text.length <= 50_000) return { chunks: [text], omittedChars }
  const chunks = []
  for (let start = 0; ; start += CHUNK_STEP) {
    chunks.push(text.slice(start, start + CHUNK_SIZE))
    if (start + CHUNK_SIZE >= text.length) return { chunks, omittedChars }
  }
}

/** Best-effort repair of common LLM JSON output; returns parsed value or null. */
export function repairJson(text: string): unknown {
  const s = text.trim()
  // Strip code fences: ```json ... ```
  const fenced = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  // Trailing commas: `,]` / `,}` -> `]` / `}`
  const noTrailing = fenced.replace(/,(\s*[\]}])/g, '$1')
  const candidates = [s, fenced, noTrailing]
  // Single-quote to double-quote conversion only when no double quotes exist.
  if (noTrailing.includes("'") && !noTrailing.includes('"')) {
    candidates.push(convertSingleQuotes(noTrailing))
  }
  for (const c of candidates) {
    try {
      return JSON.parse(c)
    } catch {
      // try the next candidate
    }
  }
  return null
}

function convertSingleQuotes(text: string): string {
  let out = ''
  let inString = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (inString && ch === '\\') {
      if (i + 1 < text.length && text[i + 1] === "'") {
        out += "'"
        i += 2
        continue
      }
      out += ch
      if (i + 1 < text.length) {
        out += text[i + 1]
        i += 2
        continue
      }
      i += 1
      continue
    }
    if (ch === "'") {
      inString = !inString
      out += '"'
      i += 1
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * Validate a parsed extraction payload into OKF entries. Unknown types,
 * empty content and malformed values are dropped; tags and confidence are
 * normalized. Returns the valid entries (possibly empty).
 */
export function validateEntries(payload: unknown): ValidEntry[] {
  if (!Array.isArray(payload)) return []
  const valid: ValidEntry[] = []
  for (const item of payload) {
    if (typeof item !== 'object' || item === null) continue
    const raw = item as Record<string, unknown>
    if (raw.routing_conflict !== undefined && typeof raw.routing_conflict !== 'boolean') throw new Error('routing_conflict must be boolean')
    const entryType = raw.entry_type
    if ((raw.routing_conflict === true || typeof raw.vault_id === 'string') &&
        (typeof entryType !== 'string' || !(EXTRACTABLE_TYPES as readonly string[]).includes(entryType) ||
         typeof raw.content !== 'string' || !raw.content.trim())) throw new Error('Cannot discard an unresolved routing conflict')
    if (typeof entryType !== 'string' || !(EXTRACTABLE_TYPES as readonly string[]).includes(entryType)) continue
    const content = typeof raw.content === 'string' ? raw.content.trim() : ''
    if (!content) continue
    const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string' && t.length > 0) : []
    let confidence = 1
    if (typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)) {
      confidence = Math.max(0, Math.min(1, raw.confidence))
    }
    const description = typeof raw.description === 'string' ? raw.description.trim() : ''
    const changeId = typeof raw.openspec_change_id === 'string' && raw.openspec_change_id ? raw.openspec_change_id : null
    valid.push({
      entry_type: entryType as ExtractableType,
      content,
      description,
      tags,
      confidence,
      openspec_change_id: changeId,
      ...(raw.routing_conflict === true || typeof raw.vault_id === 'string' ? { routing_conflict: true } : {}),
    })
  }
  return valid
}

export const __testing = {
  createSessionState,
  isSupportedVersion,
  resolveProjectName,
  resolveProjectKey,
  parseMemoryProjectDeclaration,
  verifyProjectKey,
  isValidProjectKeySyntax,
  transcriptChunks,
  formatTagCatalog,
  idleCheckpoint,
  compactingCheckpoint,
  isGitCommit,
  buildCheckpointPrompt,
  buildCommitCheckpointPrompt,
};
