# dsh-memory-vault — Documentation

Public documentation for the [dsh-memory-vault](https://github.com/Luisarg03/dsh-memory-vault)
stack: client-independent MCP memory, with optional DSH, PI and OpenCode integrations.

## Start here

- [packages.md](packages.md) — choose among the five npm packages, configure
  server-only memory, understand DSH automatic capture and migrate existing connections safely
- [testing.md](testing.md) — installed-client drift checks, native acceptance and binding lifecycle tests
- [hot-reload.md](hot-reload.md) — reconnect memory and reload skills without closing supported clients; tested boundaries and Codex caveats

## Architecture

- [multi-vault.md](multi-vault.md) — authorized workspace routing, one-call context, onboarding and copy-only migration

- [architecture.md](architecture.md) — component overview, the entry surface, and the pipelines
- Diagrams (standalone HTML, open in any browser):
  - [memory-loop](diagrams/memory-loop.html) — one session per lap: recall, work, capture, commit
  - [stack](diagrams/stack.html) — DSH integration map: plugins, server, vault
  - [session-digest](diagrams/session-digest.html) — dataflow of the session digest pipeline
  - [mcp-tool-call](diagrams/mcp-tool-call.html) — sequence of an MCP tool call
  - [capture-lifecycle](diagrams/capture-lifecycle.html) — lifecycle of per-session memory capture

## Components

| Component | What it does | Docs |
|---|---|---|
| `@luisarg/memory-server` | Standalone runtime and local administration; no host SDK dependency | [packages/memory-server/README.md](../packages/memory-server/README.md) |
| `@luisarg/memory-mcp` | Cordis bundle: MCP stdio client that connects DSH to the vault server, plus the `brain` and `checkpoint` skills | [packages/memory-mcp/README.md](../packages/memory-mcp/README.md) |
| `@luisarg/memory-auto` | Cordis bundle: auto-captures session memory at idle/commit/compaction/end checkpoints, plus the `checkpoint-auto` skill | [packages/memory-auto/README.md](../packages/memory-auto/README.md) |
| `@luisarg/memory-pi` | Optional PI integration: server and skill registration | [Package guide](packages.md#memory-pi-optional-pi-registration) |
| `@luisarg/memory-opencode` | Optional OpenCode V2 integration: server and skill registration | [Package guide](packages.md#memory-opencode-optional-opencode-v2-registration) |
| `memory-vault-server/` | Python MCP server: SQLite FTS5 + Markdown OKF | [architecture.md](architecture.md#component-overview) |
| `memory-vault/` | Starter vault: OKF templates + type registry + tag vocabulary | [memory-vault/README.md](../memory-vault/README.md) |
| `scripts/digest_session.py` | Optional standalone digest CLI (not used by the plugins) | — |

## Compatibility

- [Standalone runtime](../packages/memory-server/README.md) — client-independent
  startup, Codex setup, workspace routing, and local administration
- [compatibility.md](compatibility.md) — client versions examined, protocol vs.
  plugin compatibility, known startup gaps, and validation required before release

## Releasing

- [releasing.md](releasing.md) — version tags, the publish procedure, and
  the npm `gitHead` ↔ tag check

## Design notes

- The standalone runtime accepts `MEMORY_PATH` or `MEMORY_VAULTS_CONFIG`.
  DSH path variables belong to its optional plugins; see [configuration](../README.md#configuration).
- Markdown files under `memory-vault/projects/` are the source of truth; SQLite is a derived,
  rebuildable search index (`memory-vault-server/rebuild_index.py` rebuilds it from Markdown).
  Profiles also live in Markdown (`projects/<project>/profiles/profile.md`), with stable IDs
  and dates. Export legacy SQLite-only profiles with `MemoryStore.materialize_profiles()`
  on a verified copy before migration. A full rebuild can then recover them too.
- The digest runs in-process through `ctx.llm` — no external CLI and no digest-script env var.
- Skills ship inside the packages and register at DSH's **bundled** rank, so a user-level skill
  of the same name always wins. `checkpoint-perfil`, which maintains a personal profile layer,
  is deliberately not shipped.
- Only the DSH bundles use `dsh plugin --profile <name> add <pkg>` and `dsh.bundle`.
  The standalone server connects through native MCP configuration without those plugins.
