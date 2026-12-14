/**
 * Harness wiring for `memory-auto`. Registers exactly these hooks:
 *
 *   - `session/created`        track the session's original project directory
 *   - `session/disposed`       digest the transcript
 *   - `agent/status` (idle)    auto-capture gate
 *   - `session/event`          activity tracking; `tool/call` with a
 *                              `git commit` command and `compaction/start`
 *                              queue checkpoints
 *   - `agent/pre-step`         deliver the queued checkpoint to the agent
 *   - `ctx.effect` dispose     batch-digest sessions still pending
 *
 * Checkpoints prompt the agent; digests extract and store entries directly.
 */
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import Schema from '@deepseek-ai/schemastery'
import {
  createSessionState,
  resolveProjectKey,
  idleCheckpoint,
  compactingCheckpoint,
  isGitCommit,
  buildCommitCheckpointPrompt,
  defaultVaultPath,
  type SessionState,
} from './pure.js'
import { digestSessionDSM, transcriptOfDSM, type DigestConfig } from './digest.js'
import { skillsProvider } from './skills.js'

export const name = 'memory-auto'

export interface Config {
  memoryPath: string
  serverDir: string
  provider: string
  model: string
  maxTokens: number
  minTranscriptChars: number
  enabled: boolean
}

export const Config: Schema<Config> = Schema.object({
  memoryPath: Schema.string().default(process.env.DSH_MEMORY_PATH ?? ''),
  serverDir: Schema.string().default(process.env.DSH_MEMORY_SERVER_DIR ?? ''),
  provider: Schema.string().default('deepseek-official'),
  model: Schema.string().default('deepseek-v4-flash'),
  maxTokens: Schema.number().default(2048),
  minTranscriptChars: Schema.number().default(200),
  enabled: Schema.boolean().default(true),
})

/** Requires the harness LLM service: extraction runs in-process via ctx.llm. */
export const inject = ['llm']

/**
 * Resolve the harness home the same way the harness does (`$DSH_HOME`, or
 * `~/.dsh`). Paths must never depend on the launch cwd: DSH does not chdir.
 */
function dshHome(): string {
  const env = process.env.DSH_HOME?.trim()
  return env && env.length > 0 ? env : join(homedir(), '.dsh')
}

/** Absolute paths stay; empty/relative values resolve under the harness home. */
function resolveUnderHome(value: string, fallbackSegment: string): string {
  const v = value.trim()
  if (v.length === 0) return join(dshHome(), fallbackSegment)
  return isAbsolute(v) ? v : join(dshHome(), v)
}

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))

/** Copy the bundled dir into `target` when `key` is missing there (user data). */
function ensure(target: string, bundled: string, key: string): boolean {
  if (existsSync(join(target, key))) return false
  if (!existsSync(bundled)) return false
  mkdirSync(target, { recursive: true })
  cpSync(bundled, target, { recursive: true })
  return true
}

function toolCommand(raw: string): string | undefined {
  try {
    const args: unknown = JSON.parse(raw)
    if (args && typeof args === 'object' && 'command' in args && typeof args.command === 'string') {
      return args.command
    }
  } catch {
    // A tool/call event can precede validation and contain malformed JSON.
  }
}

export function apply(ctx: Context, config: Config) {
  // Registered before the `enabled` gate on purpose: this skill documents the
  // automatic capture *and* its knobs, which is how a session finds out that
  // capture is off and how to turn it back on. Injected rather than declared in
  // `inject` so a deployment without a skill catalog still gets capture.
  ctx.inject(['skills'], (ctx) => {
    ctx.skills.registerProvider(() => skillsProvider)
  })

  if (!config.enabled) {
    console.log('[memory-auto] disabled via config')
    return
  }

  const memoryPath = defaultVaultPath(config.memoryPath)
  const serverDir = resolveUnderHome(config.serverDir, 'memory-vault-server')

  // Self-contained install. The vault is user data, so it is copied only when
  // missing; the server directory is our code, so it is refreshed on every boot.
  // 0.1.5 copied the server only when `server.py` was absent, which froze the
  // Python code of every existing install (and shipped fixes to nobody).
  // cpSync merges: a pip `.venv` or `__pycache__` left in the target survives.
  const bundledServer = join(packageRoot, 'server')
  // `resolve` because a checkout can legitimately point serverDir at the bundle
  // itself (tests and local dev); copying a directory onto itself throws EINVAL.
  if (existsSync(join(bundledServer, 'server.py')) && resolve(bundledServer) !== resolve(serverDir)) {
    const firstBoot = !existsSync(join(serverDir, 'server.py'))
    mkdirSync(serverDir, { recursive: true })
    cpSync(bundledServer, serverDir, { recursive: true, force: true })
    if (firstBoot) console.log(`[memory-auto] installed memory-vault-server -> ${serverDir}`)
  }
  if (ensure(memoryPath, join(packageRoot, 'vault'), 'type-registry.yaml')) {
    console.log(`[memory-auto] installed vault starter -> ${memoryPath}`)
  }

  const digestConfig: DigestConfig = {
    memoryPath,
    serverDir,
    provider: config.provider,
    model: config.model,
    maxTokens: config.maxTokens,
    minTranscriptChars: config.minTranscriptChars,
  }

  if (!existsSync(join(serverDir, 'server.py'))) {
    console.warn(
      `[memory-auto] vault server not found at ${serverDir} and not bundled — the digest cannot write. ` +
      'Set DSH_MEMORY_SERVER_DIR (or run `node scripts/bundle-assets.mjs` in a checkout).',
    )
  }
  if (!existsSync(join(memoryPath, 'type-registry.yaml'))) {
    console.warn(`[memory-auto] vault starter not found at ${memoryPath} — searches will fail until it exists.`)
  }

  const states = new Map<string, SessionState>()
  const activities = new Map<string, string[]>()
  const queued = new Map<string, 'commit' | 'compaction'>()
  const sessionDirs = new Map<string, string>()
  const projectCache = new Map<string, string>() // verified keys only — never negatives
  const pendingDigests = new Set<Promise<void>>()
  let stopping = false

  const ACTIVITY_MAX_LINES = 20
  const ACTIVITY_MAX_CHARS = 80

  const track = (sessionId: string, line: string) => {
    const st = states.get(sessionId)
    if (!st) return
    st.hasActivity = true
    const list = activities.get(sessionId) ?? []
    if (!list.includes(line)) {
      list.push(line)
      if (list.length > ACTIVITY_MAX_LINES) list.shift()
      activities.set(sessionId, list)
    }
  }

  const summary = (sid: string) => (activities.get(sid) ?? []).join('\n')

  /**
   * Shared choke point for every capture path. Returns null when the key is
   * unverified: callers must STOP (no digest, no checkpoint delivery) and keep
   * the reason in their skip log. Negatives are never cached, so declaring
   * the key (`Memory project:`) or creating the vault folder revalidates on
   * the next call.
   */
  const projectFor = async (dir: string): Promise<string | null> => {
    if (!dir) {
      console.warn('[memory-auto] capture blocked: the session has no working directory')
      return null
    }
    const cached = projectCache.get(dir)
    if (cached) return cached
    // Declared (`Memory project:` in the closest AGENTS.md) beats heuristics.
    const resolved = await resolveProjectKey(dir, { vaultPath: memoryPath })
    if (!resolved.verified) {
      console.warn(`[memory-auto] capture blocked: ${resolved.message}`)
      return null
    }
    projectCache.set(dir, resolved.key)
    return resolved.key
  }

  const blockedReason = (sid: string, via: string) =>
    `[memory-auto] ${via} skip ${sid}: no verified project (see the capture-blocked warning above for how to declare it)`

  /** Shared capture gate: verified key for `sid` (synced onto `st.project`), or null after logging the skip. */
  const gatedProject = async (sid: string, via: string, dir = sessionDirs.get(sid) ?? ''): Promise<string | null> => {
    const st = states.get(sid)
    const proj = await projectFor(dir)
    if (!proj) {
      console.warn(blockedReason(sid, via))
      return null
    }
    if (st) st.project = proj
    return proj
  }

  // Session and agent notifications do not await listeners. Join the writes on unload.
  const runDigest = (sid: string, task: () => Promise<void>) => {
    const pending = task().catch((err: unknown) => {
      console.warn(`[memory-auto] digest failed for ${sid}:`, err instanceof Error ? err.message : err)
    }).finally(() => { pendingDigests.delete(pending) })
    pendingDigests.add(pending)
    return pending
  }

  ctx.on('session/created', (session) => {
    if (stopping) return
    // This event is synchronous; initialize before the first session/event.
    states.set(session.id, createSessionState(''))
    sessionDirs.set(session.id, session.header.cwd ?? '')
  })

  ctx.on('session/disposed', (session) => {
    const sid = session.id
    const st = states.get(sid)
    if (!st || stopping) return
    states.delete(sid)
    activities.delete(sid)
    queued.delete(sid)
    sessionDirs.delete(sid)
    if (!st.hasActivity) {
      console.log(`[memory-auto] digest skip ${sid}: no activity`)
      return
    }
    const dir = session.header.cwd ?? ''
    return runDigest(sid, async () => {
      const proj = await gatedProject(sid, 'digest', dir)
      if (!proj) return
      await digestSessionDSM(ctx, digestConfig, sid, dir, proj, transcriptOfDSM(await session.readEvents()))
    })
  })

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || stopping) return
    const sid = agent.session.id
    const st = states.get(sid)
    if (!st) return
    const activity = summary(sid)
    if (!idleCheckpoint(st, activity)) return
    const dir = sessionDirs.get(sid) ?? ''
    return runDigest(sid, async () => {
      const proj = await gatedProject(sid, 'idle checkpoint')
      if (!proj) {
        // Let a later idle retry once the key is fixed.
        st.checkpointDelivered = false
        return
      }
      console.log(`[memory-auto] idle checkpoint digest for ${sid}`)
      await digestSessionDSM(ctx, digestConfig, sid, dir, proj, activity)
    })
  })

  ctx.on('session/event', (session, event) => {
    const sid = session.id
    const st = states.get(sid)
    if (!st) return
    if (event.type === 'compaction/start' && st.hasActivity) {
      queued.set(sid, 'compaction')
    } else if (event.type === 'tool/call') {
      const cmd = toolCommand(event.data.arguments)?.trim()
      if (!cmd) return
      track(sid, `${event.data.name}: ${cmd.slice(0, ACTIVITY_MAX_CHARS)}`)
      if (isGitCommit(cmd)) queued.set(sid, 'commit')
    } else if (event.type === 'user/message' || event.type === 'assistant/message') {
      const message = event.type === 'user/message' ? event.data : event.data.message
      if (message.role === 'user' && message.source.kind !== 'user') return
      const text = extractTextContent(message.content).trim()
      if (text) track(sid, `${event.type}: ${text.slice(0, ACTIVITY_MAX_CHARS)}`)
    }
  })

  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const sid = agent.session.id
    const decision = await next()
    const pending = queued.get(sid)
    const st = states.get(sid)
    if (decision.kind === 'reject' || !pending || !st || stopping) return decision
    if (!await gatedProject(sid, `${pending} checkpoint`)) return decision
    if (stopping || states.get(sid) !== st || queued.get(sid) !== pending) return decision
    queued.delete(sid)
    const text = pending === 'commit' ? buildCommitCheckpointPrompt(st) : compactingCheckpoint(st, summary(sid))
    if (!text) return decision
    const checkpoint = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'memory-auto' } })
    return { ...decision, messages: [...decision.messages, checkpoint] }
  })

  ctx.effect(() => async () => {
    stopping = true
    console.log(`[memory-auto] dispose batch ${sessionDirs.size} sessions`)
    for (const [sid, dir] of sessionDirs) {
      if (!states.get(sid)?.hasActivity) continue
      const activity = summary(sid)
      runDigest(sid, async () => {
        const proj = await gatedProject(sid, 'dispose digest', dir)
        if (!proj) return
        await digestSessionDSM(ctx, digestConfig, sid, dir, proj, activity)
      })
    }
    await Promise.all(pendingDigests)
  })

  console.log(`[memory-auto] active memoryPath=${memoryPath} serverDir=${serverDir} llm=${config.provider}/${config.model}`)
}
