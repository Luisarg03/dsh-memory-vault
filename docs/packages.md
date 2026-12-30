# Choose the right memory package

**Start with `@luisarg/memory-server` and a native MCP connection.** That is enough
to search and save memories from Codex, PI, OpenCode or DeepSeek Harness. The
other packages add host integration or automation; they are not prerequisites
for the standalone server.

This guide describes the `0.7.1` packages. They share a release version, not a
host compatibility range. A package numbered `0.7.1` can still require DSH `0.3`.

## The five packages at a glance

| Package | Role | Host dependency | Required for manual memory? |
|---|---|---|---|
| `@luisarg/memory-server` | Standalone MCP runtime and local administration CLI | Compatible MCP stdio client; no host SDK | Use this implementation directly, or the runtime bundled by an optional integration |
| `@luisarg/memory-mcp` | DSH bootstrap, MCP connection and skills | Declared DSH `^0.3.0-rc.2` range | No |
| `@luisarg/memory-auto` | Event-driven capture and LLM extraction | Declared DSH `^0.3.0-rc.2` range and DSH LLM APIs | No |
| `@luisarg/memory-pi` | MCP server and skill registration in PI | PI extension APIs | No |
| `@luisarg/memory-opencode` | MCP server and skill registration in OpenCode | OpenCode V2 plugin APIs | No |

The same Python server implementation is bundled into the integrations. These
are not five independent databases: vault paths, registry bindings and connection
settings determine which memories each process can access. Clients normally
start their own stdio server processes; do not share one workspace-bound
connection across different workspace identities.

## What each package adds

### `memory-server`: storage and tools

The standalone package provides the `memory-vault` executable. It exposes 13 MCP
tools for context, search, tags, profiles, sources, exports and `store_*` writes.
Markdown is the source of truth; SQLite FTS5 is the derived search index.

It also provides explicit local administration commands for vault registration
and workspace bindings. Node.js >=22.18 and Python >=3.11 are required; `uv` is
preferred, with a pip/venv fallback. No DSH installation or account is required.

The server does not watch client conversations, select an extraction model or
automatically checkpoint a session. It writes when a client invokes a write
tool. A model can still invoke those tools according to your client's prompts
and approval policy: “server-only” does not itself enforce manual approval.

### `memory-mcp`: optional DSH convenience

This Cordis bundle bootstraps the bundled runtime/vault when needed, configures
DSH's MCP client and registers `brain` and `checkpoint` skills. It is a host
integration, not a second storage engine.

Its published `0.7.1` metadata declares the DSH `0.3` range. Do not force it into
DSH `0.4` by removing compatibility checks. Use native MCP configuration instead.

### `memory-auto`: optional DSH automation

This plugin listens to DSH session and agent events. Its capture paths include
idle, Git commit, compaction and session disposal. Depending on the event, it
digests tracked activity or queues an instruction for the agent to save entries.

Extraction uses DSH's configured LLM service; writes go through the memory MCP
tools. It can consume additional model tokens and persist information without
an explicit user checkpoint. Review the provider/model, enabled state and
capture policy before activating it. The plugin's `enabled` default is `true`;
installing only `memory-server` does not install or enable this plugin.

It also declares the DSH `0.3` range. Native MCP transport on DSH `0.4` does not
make these event hooks or SDK dependencies compatible.

### `memory-pi`: optional PI registration

This PI package registers the MCP server and bundled skills. Prefer it when
you want that convenience; use PI's native MCP configuration when you want to
manage the command, registry and connection settings yourself.

An existing manual definition takes precedence. Installing the adapter does not
upgrade or replace that definition. Its broad peer dependency is not evidence
that every PI version has been tested.

### `memory-opencode`: optional OpenCode V2 registration

This plugin registers the MCP server and bundled skills through OpenCode V2's
plugin APIs. It preserves an existing server definition and skill overrides.
It does not target OpenCode V1, and installing it does not activate DSH automatic
capture.

For native OpenCode V2 workspace routing, preserve `cwd: "."`, `pool: false`
and `codemode: false`, along with the registry environment. See the
[client configuration guide](multi-vault.md#connect-clients).

## Choose the smallest setup

- **Codex:** standalone server plus native MCP configuration. No Codex npm
  adapter is published by this repository; native skills are a separate install.
- **PI:** standalone server plus native MCP configuration, or the optional PI
  adapter. Do not add a second connection just to install the adapter.
- **OpenCode V2:** standalone server plus native local MCP configuration, or
  the optional OpenCode adapter. Check existing manual definitions first.
- **DSH `0.4`:** standalone server plus DSH's native MCP client, without
  `memory-mcp` or `memory-auto`. The native probe below covers `0.4.0-rc.2`,
  not every `0.4` release or a complete interactive session.
- **DSH in the declared `0.3` range:** the DSH bundles remain optional. Choose
  automatic capture only when you actually want its model calls and writes.

The `brain` and `checkpoint` skills are instructions, not the server or an
automation daemon. They can be installed separately. Merely discovering the
`checkpoint-auto` skill does not activate automatic capture.

## Server-only setup

For a **new** Codex connection:

```sh
codex mcp add memory-server -- npx --yes @luisarg/memory-server@0.7.1
codex mcp list
```

This basic command selects the single-vault default, `~/.memories`. Startup can
initialize a new or empty vault; it does not migrate an existing installation.
For private/work separation, configure the
[workspace registry and explicit permissions](multi-vault.md) first, then use
the [workspace-bound registration](../packages/memory-server/README.md#workspace-bound-vaults).
Do not run the basic command over an existing routed connection.

Other clients use the same executable through their native stdio configuration.
Use a pinned version or an installed absolute executable, and preserve each
client's workspace identity. See the [runtime guide](../packages/memory-server/README.md)
for requirements, flags and local administration.

### DSH Web `0.4` without the DSH plugins

The standard Web profile already includes the native MCP manager. For a **new**
connection, append a server row to its `cordis.patch.yml` (normally
`~/.dsh/profiles/web/cordis.patch.yml`, or under your custom `DSH_HOME`). Do not
replace the whole profile or its existing MCP server map.

This example requires an existing workspace registry and authorized bindings.
Replace `/absolute/path/to/vaults.json` before using it:

```yaml
- insert:
    - id: mcp-memory-server
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: memory-server
        transport: stdio
        command: npx
        args:
          - --yes
          - '@luisarg/memory-server@0.7.1'
          - serve
          - --registry
          - /absolute/path/to/vaults.json
        cwd: !!js process.cwd()
        env:
          MEMORY_WORKSPACE: !!js process.cwd()
        startupTimeoutMs: 120000
```

Start or restart Web from the intended project directory. This native connection
is **global to the Web process and bound to its launch directory**, not to each
project selected in the UI. Use that process only for the intended binding;
changing UI projects does not switch vault permissions. Restart from the other
directory to establish a different binding. An unregistered launch directory
returns `setup_required`; do not remove routing to bypass it.

An isolated probe using DSH `0.4.0-rc.2`'s native MCP client discovered all 13 tools
and closed successfully against the standalone runtime. This is not a test of
the old DSH plugins, automatic capture, model turns or automatic UI rebinding.

## Update an existing connection safely

1. Back up the client's configuration and identify its current server name,
   command, vault mode, environment and workspace settings.
2. Keep its scope. Preserve `MEMORY_PATH` for an intentional single-vault setup,
   or `MEMORY_VAULTS_CONFIG` / `--registry` and any explicit workspace for routing.
   For OpenCode V2 routing, retain `cwd: "."`, `pool: false` and `codemode: false`.
   Do not silently migrate a legacy vault or change permissions during an upgrade.
3. Update the existing command to the standalone executable. Do not register an
   additional server pointing at the same memories, or assume an adapter install
   overwrites a manual entry.
4. Reconnect the MCP process. A new chat can reuse an older server process.
5. Verify `ping`, then `get_context` and its reported project/vault before saving.
   Use synthetic data for write tests. Do not repeat a successful checkpoint just
   because another connection needs reconnection.
   If the identity is wrong, stop before writing, restore the backed-up
   configuration and reconnect before investigating the binding.
6. Only after checking the replacement, remove an unwanted optional integration
   through its host's package manager. Keep separately installed skills if needed.

## Optional does not mean deprecated

These are distinct packages, not successive versions of one MCP server. Choosing
a server-only setup does not deprecate or uninstall the integrations, and this
guide does not announce an npm deprecation.

`memory-mcp` can be replaced for manual access by native MCP configuration plus
separately installed skills. `memory-auto` is not functionally duplicated by the
standalone server: removing it removes automatic capture unless another system
provides that behavior.

If a package is retired in the future, publish an explicit migration notice.
An npm deprecation warns installers while retaining available versions;
unpublishing can break existing consumers and reproducible installations.

See [compatibility and evidence](compatibility.md) for host boundaries,
[architecture](architecture.md) for data flow, and
[release policy](releasing.md) for version and artifact guarantees.
