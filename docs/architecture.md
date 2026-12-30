# Architecture

`dsh-memory-vault` is a persistent OKF memory stack for
[DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) (DSH).
Everything installs through the standard plugin flow: each Cordis bundle
declares a `dsh.bundle` manifest and mounts with
`dsh plugin --profile <name> add <package>`.

## Component overview

![Stack architecture](diagrams/stack.png?v=2)
<sub>[Interactive version](diagrams/stack.html)</sub>

```
DeepSeek Harness (web / headless)  ← plugins and services in the profile process
├── memory-mcp        @luisarg/memory-mcp   MCP stdio client (spawns the server via its launcher)
├── memory-auto       @luisarg/memory-auto  session hooks + in-process digest
├── ctx.llm           dsh-llm service          provider deepseek-official → DeepSeek API
│        │ store_* via MCP stdio
│        ▼
└── memory-vault-server        Python MCP server · 10 tools (spawned via launcher.mjs: uv run, or pip venv fallback)
         │ SQLite FTS5 + Markdown
         ▼
    memory-vault                OKF bundle: templates · type-registry · tag-vocabulary
```

- **DSH** is the host: it loads the two bundles as Cordis plugins and exposes
  the vault to the agent as MCP tools.
- **memory-mcp** mounts `@deepseek-ai/dsh-mcp-client` pointed at the vault
  server over stdio (JSON-RPC). Tool calls reach the server, which reads and
  writes the vault.
- **memory-auto** watches the session event stream and triggers checkpoints
  (idle, git commit, compaction, session end). The post-session digest runs
  **in-process**: extraction uses the harness's own LLM service
  (`ctx.llm.stream`, provider/model configurable, `deepseek-official` by
  default — the same credentials DSH is configured with), and the resulting
  OKF entries are written through the vault server's `store_*` tools over
  stdio. No external CLI and no stored credentials.
- **memory-vault-server** (`memory-vault-server/`) is a Python MCP server:
  SQLite (WAL + FTS5) as a derived search index over Markdown OKF files, which
  remain the source of truth. Profiles are also OKF Markdown with stable IDs.
  It exposes 13 tools: `get_context`, `search_memory`, `list_tags`, `update_memory_tags`,
  `store_decision`, `store_fact`, `store_learning`, `store_convention`,
  `store_profile`, `store_source`, `export_memories`, `get_profile`, `ping`.
  Both bundles bootstrap it under the harness home: the server directory is
  refreshed on every boot (it is code, and a pip `.venv` beside it survives the
  merge), while the vault starter is copied only into a missing vault.
- **memory-vault** (`memory-vault/`) is the starter bundle: OKF templates per
  entry type, `type-registry.yaml` (source of truth for types) and
  `tag-vocabulary.json` (tag normalization). Runtime data (`projects/`,
  `raw/`, `logs/`, `memory.db`) is created on first use and excluded from git.

## Entry surface: tools and skills

![The memory loop](diagrams/memory-loop.png)
<sub>[Interactive version](diagrams/memory-loop.html)</sub>

The stack has two surfaces, and they are independent of each other:

| Surface | What it is | Who invokes it |
|---|---|---|
| **MCP tools** | The server's 10 tools, reached through `memory-mcp` over stdio | The agent, on its own judgement |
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

## Session digest pipeline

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
