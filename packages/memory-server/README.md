# @luisarg/memory-server

Client-independent memory over MCP stdio. Ships the Python server, vault starter
and Node launcher. No DSH, PI, OpenCode or Codex SDK dependency. Plugins and skills
are optional.

The standalone package is introduced in 0.7.0. It is independent of the optional
client integration packages and can be installed without cloning this repository.

## Requirements

- Node.js >=22.18 and Python >=3.11.
- Python's `sqlite3` module with FTS5 support; no separate SQLite CLI is needed.
- uv is preferred; pip/venv is the fallback. First dependency setup may need network.
- An MCP client supporting local stdio servers.
- The Codex examples use an installed CLI on PATH. Desktop users can register
  the same executable through their MCP settings.

## Install and run

```sh
npx --yes @luisarg/memory-server@0.7.0 --help
```

For a new single-vault Codex connection:

```sh
codex mcp add memory-server -- npx --yes @luisarg/memory-server@0.7.0
```

Use the same command/arguments in any compatible MCP stdio client. Keep existing
bindings and environment when updating a connection; do not add a duplicate.

## Run from the checkout

From the repository root, without installing DSH:

```sh
node scripts/bundle-assets.mjs
node packages/memory-server/bin/memory-vault.mjs --help
```

The default command serves MCP. First single-vault startup initializes
`~/.memories` if it is new or empty. Existing data is never overwritten.
A nonempty directory without a regular `type-registry.yaml` is rejected.

Choose another vault explicitly:

```sh
node packages/memory-server/bin/memory-vault.mjs init --vault /absolute/new/vault
node packages/memory-server/bin/memory-vault.mjs serve --vault /absolute/new/vault
```

Clients spawn the server themselves. Stdout is reserved for MCP, not a chat;
diagnostics go to stderr. Initialization does not migrate memories or grant permissions.

## Connect Codex

For a **new** connection, from the repository root:

```sh
codex mcp add memory-server -- node "$PWD/packages/memory-server/bin/memory-vault.mjs"
codex mcp list
```

Reconnect Codex and ask it to use the memory server's `ping` tool. This example
uses one vault; name the project explicitly when recalling or saving.
No Codex skills plugin is required for tool calls.

For an existing connection, do not add a duplicate or replace its environment.
Preserve the registry and permissions, update the executable deliberately, then reconnect.
Inspect a native entry locally with `codex mcp get memory-server --json`. Edit
that existing entry in `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`),
preserving its other settings. If a plugin owns the entry, update its source or
native plugin configuration instead of editing generated caches. Do not paste
credentials into chat.

## Workspace-bound vaults

For independent scopes, configure permissions before connecting real workspaces:
this is an **alternative** to the single-vault registration above, not another
`add` command to run over an existing server name.

```sh
node packages/memory-server/bin/memory-vault.mjs admin vault add personal \
  --path /absolute/new/personal --description 'Private knowledge' --create
node packages/memory-server/bin/memory-vault.mjs admin workspace bind /absolute/repository \
  --project org/repo --default personal --read personal --write personal
codex mcp add memory-server -- node "$PWD/packages/memory-server/bin/memory-vault.mjs" \
  serve --registry "$HOME/.config/dsh-memory-vault/vaults.json"
cd /absolute/repository
codex
```

The default admin registry is `~/.config/dsh-memory-vault/vaults.json`.
For another, use `admin --config /absolute/vaults.json ...`.
The launcher captures the caller cwd before Python starts. Pass
`--workspace /absolute/repository` if the client launches elsewhere.
Use one connection per workspace; reconnect after binding changes.
Before saving, ask for `get_context` and check the returned project/vault matches
the binding. Codex 0.180.0 was tested with bound and unbound thread directories.
An explicitly pinned `--workspace` connection must only be used for that workspace.

Flags override the corresponding environment setting. A registry enables router
mode even if `MEMORY_PATH` is present; combining router mode with `--vault` is
rejected. Remove the registry configuration deliberately before switching that
connection back to a single vault. No failure silently changes modes.

Unknown bindings return `setup_required`; invalid registries fail closed.
Router startup never creates a fallback single vault. MCP access control is not
an OS filesystem sandbox. See [routing](../../docs/multi-vault.md).

## Other clients

Use the same command in native stdio MCP configuration:

```json
{
  "command": "node",
  "args": ["/absolute/dsh-memory-vault/packages/memory-server/bin/memory-vault.mjs"]
}
```

The enclosing configuration depends on the client. OpenCode V2 needs a local
argv array, with `cwd: "."`, `pool: false` and `codemode: false` for workspace
connections. DSH's native MCP client can run the executable without the optional
`memory-mcp` and `memory-auto` plugins.

## Package and verify

```sh
node scripts/bundle-assets.mjs
mkdir -p dist/releases
pnpm -C packages/memory-server pack --pack-destination "$PWD/dist/releases"
node scripts/smoke-codex.mjs
```

To install the resulting development tarball in a dedicated local directory:

```sh
npm install --ignore-scripts --prefix /absolute/tools/memory-vault \
  /absolute/releases/luisarg-memory-server-0.7.0.tgz
node /absolute/tools/memory-vault/node_modules/@luisarg/memory-server/bin/memory-vault.mjs --help
```

Use the actual tarball path printed by `pack`. Register that installed absolute
executable in the client instead of the checkout path; do not register both.

The smoke test requires an installed Codex CLI exposing app-server MCP inventory
and tool-call methods (verified with 0.180.0). It uses a temporary Codex home,
registry, workspaces and vault. It checks discovery, write/recall, binding and
rejection of an unbound workspace,
without copying authentication, calling a model or changing live connections.
Codex may warn that temporary helper aliases are unavailable; this does not
prevent MCP tool calls.
To test an installed tarball rather than the checkout, set `MEMORY_SERVER_BIN`
to its absolute `bin/memory-vault.mjs` path when running the smoke script.

The installed executable is `memory-vault`; npm-based MCP configuration can use
`npx --yes @luisarg/memory-server@0.7.0`. Pin a verified version for long-lived use.
