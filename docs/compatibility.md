# Client compatibility

This assessment covers the `0.7.2` release and historical `0.6.0` findings. It distinguishes protocol interoperability
from native plugin compatibility. Passing one does not establish the other.

## Version 0.7.1: standalone runtime

Version 0.7.1 includes `@luisarg/memory-server`, with no host SDK dependencies.
It provides the `memory-vault` CLI, safe first-vault setup, the shared uv/pip launcher,
and local administration. PI/OpenCode adapters now use this same runtime entry point;
OpenCode connections preserve cwd and disable pooling. Existing manual definitions
are still preserved.

The real Codex CLI **0.180.0** app server has passed tool discovery (13 tools),
`ping`, synthetic write/recall, workspace-bound routing and rejection of a second
unbound thread workspace through this executable.
The reproducible check is `node scripts/smoke-codex.mjs`. It uses temporary data,
no copied authentication and no model calls. This validates Codex's native MCP
transport/tool execution, not model behavior or installation of optional skills.

DSH **0.4.0-rc.2** also passed an actual native CLI host check through
`node scripts/smoke-dsh.mjs --no-model`: 13 tools, synthetic write/read identity,
workspace authorization, frozen binding until connector restart and fresh skill
body loading in the same process/Agent/Session. Both the checkout runtime and
installed server 0.7.1 passed. This uses DSH's native MCP manager/server, not the
optional `memory-mcp`/`memory-auto` bundles. After an explicitly authorized
credential repair, a separate headless model run exposed empty-string placeholders
for optional MCP arguments. Version 0.7.2 advertises nullable optional fields,
treats their `null` values as omitted and reports invalid arguments as tool errors.
The rebuilt checkout passed a model-driven brain/checkpoint/reload/recall sequence
with `ibm-opencode/gpt-6-luna` and `ibm-opencode/gpt-6.2-sol` in the same
process/session per run. This contract fix ships in 0.7.2, not 0.7.1; that release's passing evidence remains the no-model check.
A stricter `gpt-6-luna` repetition omitted the checkpoint's pre-write duplicate
search and correctly failed the smoke, despite successful store/recall. A bounded
comparison passed 2/3 baseline runs and 3/3 runs after clarifying that a context
packet is not an actual duplicate search; this is not a deterministic guarantee.
The actual Web UI also passed the isolated native-tool-preset workflow with
`gpt-6.2-sol`: reconnect via fixture/native API, checkpoint, read-back identity,
fresh skill body and repeated checkpoint without another write. A second UI
workspace still received the launch workspace's binding; the skill refused
capture, but this is not automatic per-session routing or content isolation.
The user's standard preset and an ordinary UI reconnect button were not tested.
See [Web browser validation](testing.md#dsh-web-browser-validation) and
[native CLI testing](testing.md#dsh-native-cli).

The historical findings below apply to the 0.6.0 artifacts. In particular,
the direct-uv and fresh-vault gaps are addressed in 0.7.1, while native DSH 0.4
plugin support remains unverified.
No DSH compatibility guard has been removed.

## What MCP makes portable

The Python memory server exposes the same tools over **stdio** to different MCP
clients. A client still needs a compatible protocol version, access to the Python
runtime, a valid vault, and the correct environment and workspace identity.

There are three separate integration layers:

1. **MCP server:** initialization, tool discovery, tool calls, and memory storage.
2. **Client adapter:** plugin installation, configuration, tool names, and skill registration.
3. **Host automation:** session events and LLM-based extraction. The `memory-auto`
   implementation depends on DSH APIs; MCP does not provide those APIs to other clients.

The server's current entry point is stdio, not an HTTP endpoint. Skills are separate
files; the MCP connection does not install them.

## Evidence by client

| Client or library | Version examined | Evidence from this assessment | Not established |
|---|---|---|---|
| DeepSeek Harness | `0.3.0-rc.2` SDK target | Both DSH packages declare `engines.dsh: ^0.3.0-rc.2`; development dependencies target this SDK | A new native CLI installation or session test |
| DeepSeek Harness | `0.4.0-rc.2` | Published host dependencies inspected; 17 `memory-mcp` and 78 `memory-auto` tests pass against an isolated 0.4 SDK environment | Native plugin installation, real host lifecycle, automatic capture, and shutdown; the published 0.6.0 packages still exclude this host version |
| PI | `1.6.0` | 10 adapter tests pass; the installed PI MCP client discovers 13 tools and completes `ping`, synthetic store, and recall against the Python server | Full PI CLI extension loading and a model-driven checkpoint |
| OpenCode | `2.6.6` | Installed CLI version inspected; 12 adapter tests pass | Native plugin loading, MCP startup, and a model-driven checkpoint in this audit |
| Codex CLI | `0.180.0` | Installed CLI and stdio MCP registration interface inspected | A new end-to-end Codex connection or skills-plugin installation in this audit |
| JavaScript MCP client | `@modelcontextprotocol/client@2.2.0` | Discovers 13 tools and completes `ping`, synthetic store, and recall against Python `mcp@2.2.0` | DSH host integration; using its SDK dependency is not the same as running DSH |

The PI transport negotiated MCP `2025-11-25` successfully with Python `mcp@2.2.0`.
This demonstrates interoperability across those implementations, not compatibility
with every client or every protocol version.

Both transport probes started `server.py` directly with the existing virtual
environment's absolute Python executable and an explicitly configured temporary
vault. They did not invoke `uv`, the adapters' launch commands, or native plugin
registration. This is why the probes can pass while adapter startup remains unverified.

The isolated 0.4 SDK tests use Cordis `4.3.0` and Schemastery `3.21.0`. Their host
context and LLM services are test doubles. They are useful migration evidence,
but do not certify a working native DSH 0.4 installation.

All new store/recall checks use temporary synthetic vaults. The 21 tests in
`memory-vault-server/test_routing.py` also pass, covering router authorization,
binding snapshots, retrieval identity, context limits, and MCP argument validation.
Those are server tests, not reconnection or isolation tests inside each real host.
No live memory data, user profiles, bindings, or installed clients are
changed by these checks. The assessment ran on Linux with Node.js `26.15.1` and
Python `3.14`; it does not establish Windows, macOS, or minimum-runtime coverage.

## Why DSH 0.4 rejects the plugins

Both `memory-mcp` and `memory-auto` currently declare:

```json
{
  "engines": {
    "dsh": "^0.3.0-rc.2"
  }
}
```

That range excludes `0.4.0-rc.2`. The reported rejection is at the package
compatibility layer, before a memory-server connection is established. It does
not demonstrate a problem with MCP or imply that a vault was migrated or lost.

Changing only `engines.dsh` would leave other compatibility requirements unresolved:

| Dependency boundary | Memory plugins 0.6.0 | Published DSH 0.4.0-rc.2 stack |
|---|---|---|
| Cordis | Direct dependency pinned to `4.2.0` | `~4.3.0` |
| Schemastery | Direct dependency pinned to `3.20.0` | `~3.21.0` |
| Skill service | Peer range `^0.3.0-rc.2` | `0.4.0-rc.2` |
| LLM service, for `memory-auto` | Peer range `^0.3.0-rc.2` | `0.4.0-rc.2` |
| Development SDK | Session, scope, agent, and related packages pinned to 0.3 | Host packages use 0.4 |

The package manifests, workspace overrides, lockfile, and host-level tests need
to agree before a broader support range is published. The passing isolated tests
do not prove these dependency combinations are interchangeable in the real host.
Do not remove the guard or replace it with `*` as a compatibility fix.

## Other compatibility gaps

### Adapter startup differs from the shared launcher

The PI and OpenCode adapters currently read
[`mcp-servers.json`](../memory-vault-server/mcp-servers.json), which starts
`uv run ... python server.py` directly. They do not use `launcher.mjs`.

Consequences:

- `uv` must be on the client's PATH; these adapter paths do not use the launcher's
  pip fallback. In this assessment's shell, `uv` was not on PATH.
- The adapters register the server but do not initialize a fresh vault. The
  server requires an existing directory and a valid `type-registry.yaml`.
  A clean-install probe failed without that registry and succeeded after copying
  the contents of the [`memory-vault/` starter](../memory-vault/README.md), including
  its registry, tag vocabulary, and templates, into its temporary vault.
- In router mode, the direct Python path needs an explicitly forwarded
  `MEMORY_WORKSPACE`. It does not capture the caller's workspace through the Node
  launcher. A native setup must preserve the intended workspace and prevent
  sharing one connection across different bindings.

These are startup/configuration requirements, not MCP wire incompatibilities.
An existing DSH-created vault or a custom native configuration can hide them.

### Unrestricted metadata does not establish support

The PI package uses `@earendil-works/pi-coding-agent: "*"` as a peer dependency.
That permits installation but does not establish compatibility with all PI releases.
The inspected PI `1.6.0` installation requires Node.js `>=22.19.0`, independently
of this repository's `>=22.18` requirement.

The OpenCode adapter targets the V2 plugin API and has no version constraint that
enforces that boundary at installation. Its mocked registration tests do not
replace testing the actual OpenCode host. Do not treat OpenCode V1 and V2 as one
supported adapter target.

Codex uses native MCP configuration; the repository does not publish a Codex npm
adapter. Its native skills plugin is a separate installation and version boundary.

## Recommended validation before the next release

1. **Validate DSH 0.4 natively.** Use an isolated profile and synthetic vault.
   Reconcile the host dependencies, then test installation without compatibility
   exemptions, skill discovery, MCP calls, automatic capture, and shutdown.
   Retest 0.3 if continued support is intended.
2. **Align startup paths.** Evaluate a shared launcher for all clients, including
   explicit fresh-vault setup and workspace identity. Preserve existing user
   configuration and fail closed on missing router bindings.
3. **Exercise each real host.** Test PI, OpenCode V2, and Codex in isolated
   configurations: tool discovery, store/recall, checkpoint receipts, reconnect,
   and workspace isolation. Test skills separately from transport.
4. **Publish only demonstrated ranges.** Keep a versioned client matrix and add
   CI coverage for supported host versions. Mark other combinations unverified.
   Already published `0.6.0` artifacts require a new release for code or metadata fixes.

Until those checks pass, DSH 0.4 support remains **unverified and blocked by the
published package metadata**, even though the isolated SDK tests pass.

See [workspace-bound routing](multi-vault.md),
[the architecture](architecture.md), and [release checks](releasing.md) for
configuration and release details.
