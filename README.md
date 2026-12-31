# dsh-memory-vault

[![Codex](https://img.shields.io/badge/Codex-MCP-111111)](https://developers.openai.com/codex/)
[![OpenCode](https://img.shields.io/badge/OpenCode-MCP-333333)](https://opencode.ai/)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek_Harness-MCP-4D6BFE)](https://deepseek-harness.github.io/deepseek-harness/)
![Node.js >=22.18](https://img.shields.io/badge/Node.js-%E2%89%A522.18-339933?logo=nodedotjs)
![Python >=3.11](https://img.shields.io/badge/Python-%E2%89%A53.11-3776AB?logo=python)
![SQLite FTS5](https://img.shields.io/badge/SQLite-FTS5-003B57?logo=sqlite)

**Give your coding assistant a memory that survives the conversation.**

Keep project decisions, facts, lessons and conventions in a local Markdown vault.
Your assistant recalls them through MCP instead of starting from scratch each session.
Markdown is the source of truth; SQLite FTS5 provides the search index.

The Python server is independent of the coding client and model provider.
Use native MCP configuration in **Codex, PI, OpenCode, DSH**, or another compatible
stdio client. Plugins add convenience; they are not required by the server.

Version **0.7.1** introduces the standalone `@luisarg/memory-server` package and
unified startup. Existing npm 0.6.0 integrations keep their earlier behavior.
See [compatibility details](docs/compatibility.md) before upgrading.

[Quick start](#quick-start-codex) · [Daily use](#daily-use) ·
[Packages](#which-package-do-i-need) ·
[Other clients](#choose-your-client) · [Configuration](#configuration) ·
[Troubleshooting](#troubleshooting) · [Development](#development)

## Which package do I need?

**For manual recall and explicit checkpoints, use `@luisarg/memory-server`
through your client's native MCP configuration. You do not need all five packages.**

| Package | What it adds | When to choose it |
|---|---|---|
| `@luisarg/memory-server` | Standalone MCP server: 13 memory tools, Markdown storage, SQLite search and workspace routing | Default choice for Codex, PI, OpenCode, DSH or another compatible stdio client |
| `@luisarg/memory-mcp` | DSH bootstrap, MCP connection and `brain` / `checkpoint` skills | Optional convenience for the declared DSH `0.3` plugin range, not required for native MCP |
| `@luisarg/memory-auto` | DSH event hooks and LLM-based automatic capture | Optional automation on a compatible DSH host; can make additional model calls and save memories automatically |
| `@luisarg/memory-pi` | PI server and skill registration | Optional alternative to configuring PI's native MCP connection yourself |
| `@luisarg/memory-opencode` | OpenCode V2 server and skill registration | Optional alternative to configuring OpenCode V2's native MCP connection yourself |

These are different roles, not older editions of the server or separate memory
databases. Installing the server alone does **not** enable automatic capture or
install skills. Skills can be installed separately; registering a
`checkpoint-auto` skill does not activate the DSH automation plugin.

DSH `0.4` can use the standalone server through its native MCP client without
the two DSH `0.3` plugins. Its Web MCP connection is global to the process:
changing projects in the UI does not automatically rebind memory.
See the [package selection and migration guide](docs/packages.md) for setup,
workspace precautions and the difference between optional and deprecated.

## What you can remember

| Type | Example |
|---|---|
| Decision | Why the project chose SQLite instead of a remote database |
| Fact | A verified runtime requirement or repository constraint |
| Learning | A debugging finding worth keeping for next time |
| Convention | Agreed naming, testing, or formatting rules |
| Profile or source | Project context or an external reference you explicitly save |

Memories are organized by **project**. Optional **vaults** separate independent
scopes, such as personal and work knowledge. Tags describe topics; they do not
select a vault or grant access.

## Quick start: Codex

### 1. Check requirements

You need Node.js **>=22.18**, Python **>=3.11**, and a client with MCP stdio support.
The commands below require the Codex CLI (`codex`) on PATH. Desktop users can
register the same command through their MCP settings instead. Python's `sqlite3`
module must support FTS5; the standalone SQLite command-line app is not required.
`uv` is recommended; the launcher falls back to pip/venv when uv is unavailable.
First Python environment setup may require network.

### 2. Register the standalone runtime

For a **new** Codex memory connection, use the pinned npm package:

```sh
codex mcp add memory-server -- npx --yes @luisarg/memory-server@0.7.2
codex mcp list
```

No DSH installation is required. The client downloads the standalone package and
prepares Python dependencies on first start. For work/personal separation, use
[workspace-bound setup](packages/memory-server/README.md#workspace-bound-vaults)
instead of a single-vault default. Existing connections should be updated, not duplicated.

### Alternative: run from a checkout

From this checkout, no DSH installation or development dependencies are needed:

```sh
node scripts/bundle-assets.mjs
node packages/memory-server/bin/memory-vault.mjs --help
```

For a **new** memory connection, from the repository root:

```sh
codex mcp add memory-server -- node "$PWD/packages/memory-server/bin/memory-vault.mjs"
codex mcp list
```

Start or reconnect Codex, then ask:

> Use the memory server's ping tool.

The single-vault default is `~/.memories`. Startup initializes a new or empty
vault; existing memories are never overwritten. For another vault, add
`serve --vault /absolute/vault` after the executable in the registration command.

**Already using memory?** Do not add another server or replace configuration
blindly. Preserve your registry and bindings, update the command deliberately,
and reconnect. Use `codex mcp get memory-server --json` to inspect an existing
native entry locally; do not paste credentials into chat. For work/personal separation, use
[workspace-bound setup](packages/memory-server/README.md#workspace-bound-vaults)
instead of the single-vault quick start.

## Choose your client

| Client | Basic memory access | Optional integration |
|---|---|---|
| Codex | Native MCP configuration using the standalone runtime | Native skills installed separately |
| OpenCode V2 | Native local MCP configuration | `@luisarg/memory-opencode`: server and skills registration |
| PI | Native MCP configuration | `@luisarg/memory-pi`: server and skills registration |
| DeepSeek Harness | Native stdio MCP client | `@luisarg/memory-mcp`: bootstrap and skills; `memory-auto`: automatic capture |

See the [runtime guide](packages/memory-server/README.md) for the common executable
and [client routing settings](docs/multi-vault.md#connect-clients) for workspace connections.

The adapters in this checkout use the same runtime, including pip fallback and
first-vault setup. Existing manual definitions take precedence; installing an
adapter does not replace them.

### Optional native integrations

These install client integrations, not a different memory server:

```sh
opencode plugin add @luisarg/memory-opencode@0.7.2
pi install npm:@luisarg/memory-pi@0.7.2
```

For DSH in the declared `^0.3.0-rc.2` range, install the manual integration:

```sh
dsh plugin --profile web add @luisarg/memory-mcp@0.7.2
```

Only if you want automatic capture, add `memory-auto` separately. It is enabled
by default when activated and can make additional model calls and save memories
without an explicit checkpoint:

```sh
dsh plugin --profile web add @luisarg/memory-auto@0.7.2
```

- Version 0.7.1 PI/OpenCode adapters share first-vault setup and uv/pip fallback.
  Older 0.6.0 adapters require uv and an initialized vault.
- The OpenCode adapter targets **V2**; do not assume V1 plugin compatibility.
- Published DSH plugins declare the compatible **0.3.0-rc.2 / 0.3 range**.
  They reject DSH 0.4.0-rc.2. That restriction does not belong to the Python server.
  Native DSH 0.4 plugin support remains unverified.
- Automatic capture is a DSH plugin feature, not something MCP installs in other clients.

## Daily use

Tell your assistant what to recall or save. Tool prefixes vary between clients;
you do not need to type the tool names yourself.

> For project demo, remember this convention: use pnpm for dependencies.

> Recall the context saved for project demo.

> Search memory for the deployment decision in project demo.

In workspace-bound mode, the connection identifies the project. In single-vault
mode, provide the project explicitly when recalling or saving.
The server exposes **13 tools**, including `get_context`, `search_memory`, `store_*`,
profiles, sources, exports and tag maintenance.

### Skills are optional

| Skill | Purpose |
|---|---|
| `brain` | Recall compact project context |
| `checkpoint` | Save selected reusable findings from the conversation |
| `checkpoint-auto` | Explain DSH automatic capture; it does not activate automation |

Adapters or a native skills plugin can provide these instructions. Slash-command
availability depends on the client. Codex can call MCP tools without installing skills.

**Successful memory writes complete a checkpoint.** A Git commit is separate
and requires an explicit request. Do not repeat successful checkpoints just
because a connection needs refreshing.

### Optional DSH automatic capture

`memory-auto` observes DSH session events. A detected commit command or compaction
queues a checkpoint prompt; eligible idle/session-end paths can extract and save
entries directly using DSH's configured LLM service. This consumes additional
model calls and tokens. Set `enabled: false` in its plugin configuration to disable it.

It is not required by the server. See
[automatic capture](packages/memory-auto/skills/checkpoint-auto/SKILL.md).

## Configuration

| Setting | Meaning |
|---|---|
| `--vault PATH` / `MEMORY_PATH` | One vault; default `~/.memories` |
| `--registry PATH` / `MEMORY_VAULTS_CONFIG` | Enable explicit workspace-to-vault routing |
| `--workspace PATH` / `MEMORY_WORKSPACE` | Actual workspace; router default is caller cwd |
| `DSH_MEMORY_PATH` / `DSH_MEMORY_SERVER_DIR` | Legacy DSH plugin paths, not standalone requirements |

Flags override the corresponding environment setting. Router configuration takes
precedence over `MEMORY_PATH`; an explicit `--vault` combined with router mode is
rejected. To deliberately switch to single-vault mode, remove the registry
argument/environment from that connection first. Errors never trigger a fallback.

Router mode never silently falls back to a single vault. Unknown workspaces return
`setup_required`; permissions remain fixed until reconnection.
Routing is an MCP access boundary, **not an OS filesystem sandbox**.

Use `memory-vault admin` for explicit setup; management is not exposed as MCP tools.
See [routing and migration](docs/multi-vault.md). Upgrades do not migrate or split
vaults automatically. Back up and test copies before changing storage or rebuilding indexes.

## Troubleshooting

| Symptom | Check |
|---|---|
| `setup_required`, but the binding exists | Reconnect. A new chat can reuse an old server process. |
| Existing chats still use old code | Finish active work, then reconnect the MCP or reload client resources. See [hot reload](docs/hot-reload.md); restart only if the client cannot replace the connection. |
| Initialization refuses a directory | It has files but no regular `type-registry.yaml`. Inspect it or choose a new directory; do not overwrite it. |
| Python preparation fails | Check Python/venv, uv if installed, network and writable runtime/cache directories. |
| DSH rejects a plugin | Check native plugin compatibility, not just MCP protocol support. |
| Skills or tool names differ | Check client integration and user-level overrides. MCP does not install skills. |

A recall failure after upgrade does not prove memories were lost. Inspect
configuration and connection identity before repeating a successful checkpoint.

## Development

```sh
pnpm install --ignore-scripts
pnpm build
pnpm lint
pnpm -r test

# Real Codex MCP calls; temporary data, no model calls
node scripts/smoke-codex.mjs
```

The build bundles the same Python runtime and starter into the standalone package
and optional integrations. No vault data or virtual environments ship.
To package the standalone runtime locally:

```sh
mkdir -p dist/releases
pnpm -C packages/memory-server pack --pack-destination "$PWD/dist/releases"
```

Releases must bump all packages consistently; do not overwrite published artifacts.
New npm packages need first-publication/trusted-publisher setup before CI can
publish them. See [release checks](docs/releasing.md).

## More documentation

- [Installed-client checks and testing levels](docs/testing.md)
- [Package selection, server-only setup and migration](docs/packages.md)
- [Standalone runtime and Codex setup](packages/memory-server/README.md)
- [Architecture and optional automation](docs/architecture.md)
- [Compatibility and validation evidence](docs/compatibility.md)
- [Workspace bindings and migration](docs/multi-vault.md)
- [Backup and safe index rebuilding](docs/central-zone.md#reindexado-con-copia-verificable)
- [Retrieval measurements](docs/perf-retrieval.md)
- [Documentation index](docs/README.md)
