# dsh-memory-vault

![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-dsh-4D6BFE?logo=deepseek)
![Cordis 4.0.1](https://img.shields.io/badge/Cordis-4.0.1-6C5CE7)
![pnpm 10.15.0](https://img.shields.io/badge/pnpm-10.15.0-F69220?logo=pnpm)
![Node.js ≥22.18](https://img.shields.io/badge/Node.js-%E2%89%A522.18-339933?logo=nodedotjs)
![TypeScript 7.0](https://img.shields.io/badge/TypeScript-7.0-3178C6?logo=typescript)
![Python ≥3.11](https://img.shields.io/badge/Python-%E2%89%A53.11-3776AB?logo=python)
![uv 0.11](https://img.shields.io/badge/uv-0.11-0B0B0F?logo=uv)
![MCP ≥1.2](https://img.shields.io/badge/MCP-%E2%89%A51.2-7C3AED)
![SQLite FTS5](https://img.shields.io/badge/SQLite-FTS5-003B57?logo=sqlite)
![Vitest 5.0](https://img.shields.io/badge/Vitest-5.0-6E9F18?logo=vitest)
![tsdown 0.23](https://img.shields.io/badge/tsdown-0.23-38BDF8)
![oxlint 1.82](https://img.shields.io/badge/oxlint-1.82-FF6B6B)

Persistent OKF memory for [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) (DSH):
a Python MCP server (SQLite FTS5 + Markdown), two Cordis plugins (`memory-mcp`, `memory-auto`)
that expose it to the agent as **tools and commands**, and a vault starter with templates and a
type registry.

![The memory loop](docs/diagrams/memory-loop.png)

One lap per session: the agent **recalls** what the vault already knows, **works**, the
checkpoints **capture** what happened, and the digest **commits** the durable state back — so the
next lap starts from a richer record. Markdown stays the source of truth; SQLite FTS5 is an index
derived from it.

## What an install gives you

| | |
|---|---|
| **13 MCP tools** | `get_context` · `search_memory` · `list_tags` · `update_memory_tags` · `store_decision` · `store_fact` · `store_learning` · `store_convention` · `store_profile` · `store_source` · `export_memories` · `get_profile` · `ping` |
| **3 commands** | `/brain` and `/checkpoint` ship with `memory-mcp`; `/checkpoint-auto` ships with `memory-auto` |
| **Automatic capture** | digests on git commit, compaction, idle and session end — extracted in-process through the harness's own LLM service |
| **A vault** | OKF bundle with per-type templates, a type registry and a tag vocabulary; runtime data is created on first use |

## Install

Use plugin version **0.5.0** for DSH **0.3.0-rc.2 or newer in the 0.3 series**.
For DSH 0.2, stay on plugin version **0.3.1**. No version exemptions are needed.

**Install from npm:**

```sh
# 1. install both plugins (npm, prebuilt — no build approvals, no repo clone)
dsh plugin --profile web add @luisarg/memory-mcp@0.5.0 @luisarg/memory-auto@0.5.0

# 2. launch — first boot installs the vault server under $DSH_HOME (~/.dsh by
#    default) and the vault starter at ~/.memories, automatically
dsh web

# verify
dsh --profile web --dump-config | grep -A8 memory
```

> The version is pinned because pnpm's default `minimumReleaseAge` (3 days) would otherwise
> resolve an older release. The bundled Python server is refreshed on every boot; the vault is
> never overwritten — it copies only what is missing, so your entries survive upgrades.

> **Upgrading to 0.4.0** does not require a manual reindex. If you need to rebuild the
> index, [back up and test a copy first](docs/central-zone.md#reindexado-con-copia-verificable).
> Profiles are stored as OKF Markdown too. Materialize legacy SQLite-only profiles on a verified copy before migration; rebuild reports ambiguous entries instead of merging them.

> **Upgrading from 0.1.5**: the default vault moved from `$DSH_HOME/memory-vault` to
> `~/.memories` (the central zone in [`docs/central-zone.md`](docs/central-zone.md)). Entries
> written by 0.1.5 therefore stay in the old directory until you move them
> (`rsync -a --ignore-existing ~/.dsh/memory-vault/projects/ ~/.memories/projects/`) or point
> `DSH_MEMORY_PATH` back at it.

**Install from a local checkout** (including before npm publication):

```sh
pnpm install --ignore-scripts
pnpm build
mkdir -p dist/releases
pnpm -C packages/memory-mcp pack --pack-destination "$PWD/dist/releases"
pnpm -C packages/memory-auto pack --pack-destination "$PWD/dist/releases"
dsh plugin --profile web add "$PWD/dist/releases/luisarg-memory-mcp-0.5.0.tgz" "$PWD/dist/releases/luisarg-memory-auto-0.5.0.tgz"
```

Keep the local tarballs for subsequent package operations. Installing the repo root
from GitHub is **not** supported (the root has no `dsh.bundle`) — use npm or the tarballs.

Releases are published by CI: pushing a `v<version>` tag builds, tests, validates the tarballs
and publishes all four packages to npm with a
[provenance attestation](https://docs.npmjs.com/generated-provenance-statements), authenticated
by GitHub OIDC without a publish token. What runs before an artifact ships is in
[`docs/releasing.md`](docs/releasing.md).

## Components

| Component | What it does | Bundle |
|---|---|---|
| `memory-mcp` | MCP stdio client: spawns the vault server, exposes its tools and the `brain` / `checkpoint` skills | `@luisarg/memory-mcp` |
| `memory-auto` | Session hooks + in-process digest, and the `checkpoint-auto` skill | `@luisarg/memory-auto` |
| `memory-pi` | PI adapter: registers the `memory-server` MCP entry + skills (`pi install npm:@luisarg/memory-pi`) | `@luisarg/memory-pi` |
| `memory-opencode` | OpenCode V2 adapter: registers the MCP entry + skills (`opencode plugin add`) | `@luisarg/memory-opencode` |
| `memory-vault-server/` | Python MCP server: SQLite FTS5 + Markdown OKF | — |
| `memory-vault/` | Vault starter: templates + type registry + tag vocabulary | — |
| `scripts/digest_session.py` | Optional standalone digest CLI (not used by the plugins) | — |

![Stack architecture](docs/diagrams/stack.png?v=2)

## Use it

### Ask in the chat

The agent reaches the vault through MCP tools (`mcp__memory__*` — the server is named `memory`);
you do not call them yourself:

| You say | Tool the agent uses |
|---|---|
| "search your memory for `<topic>`" | `search_memory` |
| "remember this: `<fact/decision>`" | `store_decision` / `store_fact` / … |
| "export everything you know about `<project>`" | `export_memories` |
| "summarize my profile" | `get_profile` |

### Bundled skills

Both plugins also ship the commands that drive those tools, so a fresh install gets them without
copying anything into a skill directory:

| Command | Ships with | What it does |
|---|---|---|
| `/brain` | `memory-mcp` | Reads the vault: topic search, recall by project, profile, full export |
| `/checkpoint` | `memory-mcp` | Captures the session as `decision`/`fact`/`learning`/`convention` entries; Git commit only on explicit request |
| `/checkpoint-auto` | `memory-auto` | Explains and steers the automatic capture: triggers, the `[memory-checkpoint]` marker, the knobs |

They register at DSH's **bundled** rank, the weakest in the local discovery table, so a skill of
the same name in `~/.agents/skills`, `~/.dsh/skills` or a project's `.agents/skills` still wins —
these are defaults, not a takeover. To override one, copy its `SKILL.md` out of
`packages/*/skills/` into your skill root and edit it: the file is the single source of its own
name, description and usage guidance, so it works in both places.

### Automatic capture

`memory-auto` triggers digests on git commits, compactions, idle sessions and session end. Digests log as
`[memory-auto] …` lines in the harness console, and the entries land under
`<vault>/projects/<project>/<type>/` (Markdown) plus the SQLite FTS5 index. The extraction runs
**in-process** through `ctx.llm` — the credentials DSH is already configured with — so there is no
external CLI and no stored key. Set `enabled: false` in the plugin config to turn it off.

## Configuration

**Optional multi-vault routing and fast recall:** `get_context` retrieves bounded
project context in one call. Bind workspaces to authorized vaults with the local
administration CLI; enable with `MEMORY_VAULTS_CONFIG` and `MEMORY_WORKSPACE`.
Explicit cross-project searches remain supported inside the authorized scope.
Nothing migrates automatically; see [multi-vault setup and migration](docs/multi-vault.md).

DSH does **not** chdir: the launch directory is irrelevant and paths are absolute. They resolve
in this order:

1. Env vars (override everything): `DSH_MEMORY_PATH`, `DSH_MEMORY_SERVER_DIR`.
2. Defaults: the vault at `~/.memories` (the OS home — `DSH_HOME` does not move it) and
   the server at `$DSH_HOME/memory-vault-server` (`~/.dsh` when `$DSH_HOME` is unset).
3. Profile patch (`cordis.patch.yml`) or `--patch` overlay with explicit values.

| Env var | Used for | Default |
|---|---|---|
| `DSH_MEMORY_PATH` | vault directory (the server receives it as `MEMORY_PATH`) | `~/.memories` |
| `DSH_MEMORY_SERVER_DIR` | directory with `server.py` | `$DSH_HOME/memory-vault-server` |

Plugin-level config (patch layer): `provider` (`deepseek-official`), `model`
(`deepseek-v4-flash`), `maxTokens`, `minTranscriptChars`, `enabled`.

The vault starter is an OKF bundle: `templates/` (one per entry type), `type-registry.yaml`
(source of truth for types) and `tag-vocabulary.json` (tag normalization). Runtime data
(`projects/`, `raw/`, `logs/`, `memory.db`) is created by the server on first use and excluded
from git.

**Runtime for the server**: `uv` on PATH is recommended but not required. The bundled
`launcher.mjs` first runs `uv sync --locked --directory <dir>`; when uv is absent or that
preflight fails, it falls back to a serialized pip-managed venv at `.venv-pip`
(`python3 -m venv` + `pip install -r requirements.txt`; the first boot needs network). The
pip environment is separate from uv's `.venv`, and concurrent starts share an OS-level lock so
only one bootstraps it. The first pip or uv environment bootstrap may need network; the
helper bounds pip and venv commands at 300s and 120s by default. The Windows `msvcrt` lock
path is implemented but not covered by the CI tests. Once the server process starts, a
failure is reported as-is — the launcher never starts a second server on the same stdio
stream. Both packages are self-contained: they ship the Python server and the vault starter.

## Operations

```sh
# composed config shows both bundles with the resolved paths
dsh --profile web --dump-config | grep -A8 memory

# what the vault holds (default vault: ~/.memories)
ls ~/.memories/projects/               # per-project OKF entries
grep -i "digest" ~/.memories/log.md    # digest markers

# talk to the vault MCP server directly (standalone smoke test)
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"cli","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ping","arguments":{}}}' \
  | MEMORY_PATH=$HOME/.memories uv run --locked --directory memory-vault-server python server.py

# a second harness instance on another port (testing without touching your main session)
pnpm dsh web --port 3090
```

### Troubleshooting pnpm

- `unable to open database file` → the pnpm store is not writable (sandboxed environment). Use
  `--store-dir ./.pnpm-store` on every `pnpm install` and on
  `dsh plugin --profile X --store-dir ./.pnpm-store add ...`.
- `dsh: pnpm failed` when installing from GitHub → only applies to packages with a `prepare`
  script; copy the printed key into the profile's `pnpm-workspace.yaml` (allowBuilds). The
  subpackages of this monorepo cannot be installed with `github:...` at all — use npm or a
  tarball.

## Other MCP clients: opencode and PI

The vault is a plain stdio MCP server, so any MCP client can use the same server and the same
vault (see [`docs/central-zone.md`](docs/central-zone.md) for the shared-vault layout). Instead of
hand-writing the client config, install the adapter package for your client — it registers the
`memory-server` MCP entry and the skills itself:

```sh
opencode plugin add @luisarg/memory-opencode   # OpenCode V2: MCP `memory-server` + skills
pi install npm:@luisarg/memory-pi              # PI: mcp.json entry (via extension) + skills
```

The OpenCode adapter targets **OpenCode V2** (verified with 2.6.6). If you already installed
it in V2, run `opencode plugin update @luisarg/memory-opencode`. On OpenCode V1, pin the
adapter to `@luisarg/memory-opencode@0.4.0`. Automatic capture is a DSH feature;
use the bundled `checkpoint` skill for manual capture in OpenCode.

Both adapters read the canonical server spec bundled at `<pkg>/server/mcp-servers.json` — one
flat `memory-server` entry — and translate it to their client's dialect: OpenCode needs the
`environment` key and a shell-free argv array, PI takes `command` + `args` + `env`. Tool names
follow each client's convention (`memory-server_*` in OpenCode, `mcp__memory-server__*` in PI).
`uv` must be on PATH for the adapters (same as the manual config below).

An existing config wins in both clients: OpenCode keeps a `memory-server` you declared yourself,
and a homonymous server in PI's `mcp.json` takes precedence over the extension-registered one.
For a custom vault, declare your own entry with `MEMORY_PATH` — the shared default is
`~/.memories`.

For manual OpenCode V2 setup, put this in `opencode.json(c)`. Keep `codemode: false`
if you want the bundled skills to use your `memory-server` entry:

```jsonc
{
  "mcp": {
    "servers": {
      "memory-server": {
        "type": "local",
        "command": ["uv", "run", "--directory", "/absolute/path/to/memory-vault-server", "python", "server.py"],
        "environment": { "MEMORY_PATH": "/absolute/path/to/.memories" },
        "codemode": false
      }
    }
  }
}
```

MCP does not transfer the `SKILL.md` files. Without an adapter, copy them into a directory
the client reads and change the DSH tool prefix `mcp__memory__` to `memory-server_` for
OpenCode or `mcp__memory-server__` for PI.

The optional `scripts/digest_session.py` also uses OpenCode V2. It sends a stateless
request through OpenCode's experimental text generation API, using the repository's
default model or a `--model provider/model[#variant]` override. The selected model and
provider must be available in the OpenCode server's base configuration; the generation
endpoint does not load provider definitions from the project.

## Development

```sh
pnpm install
pnpm -r build

# run the harness against the checkout, with an overlay (paths relative to the repo cwd)
dsh web --patch ./examples/dev-memory.cordis.yml
```

```
packages/memory-mcp/          # cordis bundle: MCP stdio client (+ brain, checkpoint skills)
packages/memory-auto/         # cordis bundle: automatic session digest (+ checkpoint-auto skill)
packages/memory-pi/           # PI adapter package (extension + skills + bundled server)
packages/memory-opencode/     # opencode adapter package (plugin + skills + bundled server)
memory-vault-server/          # Python MCP server (SQLite + Markdown OKF)
memory-vault/                 # vault starter (templates + type registry)
scripts/digest_session.py     # optional standalone digest CLI (not used by the plugins)
examples/dev-memory.cordis.yml       # memory-mcp
examples/dev-memory-auto.cordis.yml  # memory-mcp + memory-auto
```

`pnpm -r build` runs each package's build; `pnpm bundle` copies the server, the vault starter and
the skills (with the tool prefix rewritten per adapter) into the packages, so a release tarball is
self-contained. CI runs lint, build and the test suites on every push
(`pnpm lint && pnpm -r build && pnpm -r test`).

## Docs

- [`docs/`](docs/README.md) — architecture, diagrams, the central zone, releasing
- [Releasing & version tags](docs/releasing.md) — which commit each `v*` tag maps to
- [Your first plugin](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/)
- [Build a tool](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/tool)
- [Plugin configuration](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/config)
- [Package and install](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/publish)
