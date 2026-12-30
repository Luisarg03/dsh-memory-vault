# Architecture

The memory server is independent of the coding client and model provider.
`@luisarg/memory-server` is the standalone distribution introduced in 0.7.1.
DSH, PI and OpenCode packages are optional integrations, not core dependencies.

## Component overview

```text
Codex / PI / OpenCode / DSH / another MCP stdio client
                         │
                         ▼
                memory-vault executable
       safe single-vault setup or explicit registry
            shared uv / pip environment launcher
                         │ stdio
                         ▼
             Python memory-vault-server
          13 tools · routing · authorization
                         │
                         ▼
                Markdown + SQLite FTS5

Optional per-client layer: skills, plugin registration, session hooks
DSH-only automation: memory-auto → host LLM → store_* MCP calls
```

- **Standalone runtime:** `packages/memory-server/bin/memory-vault.mjs` delegates
  to `server/runtime.mjs`. It accepts the same vault/registry/workspace contract
  regardless of the client. It requires Node and Python, but no host SDK or LLM.
- **Initialization:** only new or empty single-vault directories are initialized
  from the bundled starter. Existing files are never overwritten. Nonempty roots
  without a regular type registry and symlink roots are rejected. Router mode
  never initializes a fallback vault or infers permissions.
- **Launcher:** `launcher.mjs` prepares a locked uv environment or a serialized
  pip/venv fallback, then starts one Python process. The runtime captures caller
  workspace identity before Python changes directory. Stdout remains MCP-only.
- **Python server:** handles reads, writes, bounded context and authorization.
  Markdown OKF is the source of truth; SQLite WAL/FTS5 is the derived index.
  It exposes `get_context`, `search_memory`, `list_tags`, `update_memory_tags`,
  `store_decision`, `store_fact`, `store_learning`, `store_convention`,
  `store_profile`, `store_source`, `export_memories`, `get_profile`, and `ping`.
- **Administration:** `memory-vault admin` runs the existing local CLI outside
  MCP. Registration, binding and migration are not ordinary model-facing tools.
- **Client integrations:** PI/OpenCode register the shared runtime and optional
  skills. OpenCode connections use caller cwd and disable pooling. Codex uses
  native MCP configuration; its skills plugin is separate and optional.
- **DSH plugins:** `memory-mcp` bootstraps assets and skills; `memory-auto`
  observes DSH events and uses `ctx.llm`. Their SDK requirements do not apply to
  the standalone server. Native DSH plugin compatibility is a separate matrix.

The same runtime and starter are bundled into each distribution for self-contained
installation. No user memories, indexes, virtual environments or host credentials
are included. No upgrade automatically migrates an existing vault.

The sections below describe the optional DSH skill/automation integration in
more detail. The older [DSH stack diagram](diagrams/stack.png?v=2) depicts that
integration, not a requirement imposed on other clients.

## Entry surface: tools and skills

![The memory loop](diagrams/memory-loop.png)
<sub>[Interactive version](diagrams/memory-loop.html)</sub>

The stack has two surfaces, and they are independent of each other:

| Surface | What it is | Who invokes it |
|---|---|---|
| **MCP tools** | The server's 13 tools, reached through `memory-mcp` over stdio | The agent, on its own judgement |
| **Skills** | Markdown instruction sets the plugins register on `ctx.skills` | The agent, or the user typing `/name` |

`memory-mcp` contributes `brain` (read the vault) and `checkpoint` (capture the session);
`memory-auto` contributes `checkpoint-auto` (what the automatic capture does and how to steer
it). Each plugin ships its skills as `skills/<name>/SKILL.md` assets and registers a provider:

- `ctx.inject(['skills'], …)` rather than a declared `inject`, so a deployment with no skill
  catalog still gets the vault bootstrap, the MCP client and the automatic capture;
- `BUNDLED_SKILL_RANK`, the weakest rank in DSH's local discovery table, so nothing is taken
  over — a same-named skill in any user or project root still wins.

DSH resolves duplicate skill names by rank, lowest first:

| Rank | Source | Root |
|---|---|---|
| 100 / 200 | project | `<project>/.dsh/skills`, `<project>/.agents/skills` |
| 250 | runtime | `ctx.skills.register()` |
| 300 | custom | `customSkillDirs` |
| 400 / 500 | user | `$DSH_HOME/skills`, `~/.agents/skills` |
| 600 | bundled | skills shipped inside a plugin (this stack) |

The provider parses each shipped `SKILL.md`'s frontmatter with `yaml` — the same dependency the
harness's own filesystem provider uses — so the file is the single source of its name,
description and usage guidance, and the same file works copied into a user skill root. A skill
that is no longer loadable resolves to `undefined`, which the registry hands back to its caller
as "no longer available" instead of surfacing a raw filesystem error.

## DSH session digest pipeline

![Session digest pipeline](diagrams/session-digest.png?v=2)
<sub>[Interactive version](diagrams/session-digest.html)</sub>

Session events are captured by `memory-auto` at checkpoints. When the gate
passes (activity recorded and transcript ≥ `minTranscriptChars`), the plugin
extracts entries **in-process**: it streams the extraction prompt through
`ctx.llm` (the harness's own LLM service, provider/model configurable,
`deepseek-official` by default), repairs and validates the JSON result, and
writes the entries through the vault server's `store_*` tools over MCP stdio —
the same write path the agent's checkpoint flow uses, keeping Markdown and the
SQLite FTS5 index in sync. Retries are bounded; a failed digest is logged and
never takes the agent down.

## MCP tool call

![MCP tool call](diagrams/mcp-tool-call.png?v=2)
<sub>[Interactive version](diagrams/mcp-tool-call.html)</sub>

The agent issues `tools/call`; `memory-mcp` forwards JSON-RPC over stdio to
`memory-vault-server` (spawned by its bundled `launcher.mjs`, which
uses `uv run` or falls back to a pip-managed `.venv`), which queries the store and
returns the tool result. The server runs as a separate process: a server crash
never takes the agent down.

## Per-session capture lifecycle

![Capture lifecycle](diagrams/capture-lifecycle.png?v=2)
<sub>[Interactive version](diagrams/capture-lifecycle.html)</sub>

Sessions are registered on creation; the capture rail runs
`created → active → gate → checkpoint → queued → digested`. The gate only
digests when there is recorded activity and a transcript above the minimum.
A failed digest is retried without losing the queue; the session keeps running
in the meantime. On session end the plugin flushes a post-session digest
(dispose path).

## Configuration

DSH does not chdir, so paths never depend on the launch directory. Resolution
order: env vars (`DSH_MEMORY_PATH`, `DSH_MEMORY_SERVER_DIR`) → defaults (the
vault at `~/.memories`, the server under the harness home at
`$DSH_HOME/memory-vault-server`; `~/.dsh` when unset) → explicit profile patch
values. The vault default follows the OS home, not `DSH_HOME`.

| Variable | Used by | Default |
|---|---|---|
| `DSH_MEMORY_PATH` | server (`MEMORY_PATH`), memory-auto, memory-mcp | `~/.memories` |
| `DSH_MEMORY_SERVER_DIR` | memory-mcp and memory-auto (server directory) | `$DSH_HOME/memory-vault-server` |

Plugin-level config (patch layer): `provider` (`deepseek-official`),
`model` (`deepseek-v4-flash`), `maxTokens`, `minTranscriptChars`, `enabled`.

Runtime: `uv` on PATH, or Python ≥3.11 — `launcher.mjs` runs the server
with `uv run` and falls back to a pip-managed `.venv` (`python3 -m venv` +
`pip install -r requirements.txt`) when uv is missing.

## Layer order

1. `dsh.profile.bundles` (base + each installed bundle)
2. `$DSH_HOME/profiles/<name>/cordis.patch.yml`
3. `$DSH_HOME/cordis.patch.yml`
4. `--patch` overlays

Patch replaces `config` wholesale — it does not merge.
