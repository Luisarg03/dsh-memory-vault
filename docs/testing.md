# Memory integration testing

Passing unit tests or an audit is not proof that a client is using the intended
skills, workspace, registry or vault. Test those boundaries separately.

## Automated gates

- Build the packages before testing: adapter skills and runtime files are generated.
- CI checks the shipped `workspace-binding-v1` skill contract, not a guessed tool prefix.
- Installation regressions cover stale skills, missing binding safeguards, a new
  runtime with an old `MEMORY_PATH`, a server-directory cwd, and symlinked overrides.
- Python MCP onboarding tests start an unbound connection, explicitly bind its
  workspace through the admin CLI, confirm that arguments cannot refresh that
  connection, restart it, and verify the new identity and cross-vault denials.
- Keep the existing native host/protocol smoke tests and synthetic write tests.
  No test needs a real user vault, model call, or broader permissions.

## Check an installation, not just the checkout

Run the read-only checker against the skill directories actually selected by
each host, including user/plugin overrides, and all relevant PI JSON config layers:

```sh
node scripts/check-memory-installation.mjs \
  --skills /absolute/active/skills \
  --pi-config /absolute/global/mcp.json \
  --pi-config /absolute/project/.pi/mcp.json
```

The checker reads skill Markdown/frontmatter and plain JSON config only. It
does not read memory contents, open SQLite, bind workspaces, restart clients or
evaluate shell expressions. It detects known contract/config drift, not every
possible semantic defect. A pass is not proof of a live MCP binding.

For PI, also run `node scripts/smoke-pi-skills.mjs` from the intended workspace.
It starts the installed CLI in ephemeral RPC mode without extensions or a model
turn, asks for its selected skill/template sources, and validates those files.
This catches a stale user template overriding a correct package skill. It does
not prove that the MCP adapter extension can connect.

## Executable PI and OpenCode smoke tests

Run against the built source runtime, using the installed clients:

```sh
node scripts/smoke-pi.mjs
node scripts/smoke-pi.mjs --model-turn
node scripts/smoke-opencode.mjs
```

Both scripts create independent temporary personal/work vaults and three
workspaces: personal-only, work-only and unbound. They verify binding identity,
write a synthetic convention, compare its returned ID with search/context IDs,
reject cross-vault access and reject the unbound workspace. Fixtures and owned
client processes are removed on exit. They never bind a real workspace or write
to a real vault. Normal client authentication/cache metadata may be accessed.
OpenCode retains archived synthetic sessions in its normal local history; fixture
cleanup does not delete those diagnostic traces.

PI requires the installed `pi-mcp-adapter`. Its default mode calls tools through
the real PI extension event bus without inference. That API masks server error
codes as `tool_error`; the optional model-driven run verifies `setup_required`
and `vault_unavailable` in actual tool results. It disables ambient extensions,
skills, context files and built-in tools, then loads only the explicit adapter.

OpenCode uses its v2 configuration schema, a temporary configuration directory,
and a private standalone server per workspace. It reuses host authentication,
but copies only non-secret endpoint/model metadata, not credentials, plugins,
skills or MCP definitions. Its test always performs real model inference.

Model runs incur provider usage and need working authentication. Defaults are
`deepseek/deepseek-flash` for PI and `ibm-opencode/gpt-6-luna` for OpenCode on this
installation. Override with `PI_SMOKE_MODEL` / `OPENCODE_SMOKE_MODEL`; OpenCode
currently requires a configured provider with `settings.baseURL` in the global
`opencode.jsonc`. These are opt-in local tests, not credential-dependent CI gates.
Override `MEMORY_SERVER_BIN` to test an installed/released runtime instead of the
checkout. `PI_BIN`, `PI_MCP_ADAPTER` and `OPENCODE_BIN` select installed clients.

These isolated scenarios do not exercise skill invocation or binding changes on
an existing connection. Run `node scripts/smoke-hot-reload.mjs` for those: it
invokes copies of installed brain/checkpoint skills through PI RPC and OpenCode
skill attachments, keeps the same process/session, changes a synthetic binding,
reconnects only the MCP, and reloads a version-marked skill. It checks returned
binding/receipt IDs and preserved history. It does not automate visual TUI input.
See [hot-reload.md](hot-reload.md) for operational commands and their scope.
Native model runs are not deterministic: one OpenCode qualification run skipped
the required fresh context call before reconnect, so the gate failed; a subsequent
complete run passed. The assertion reports the phase and visible assistant answer.
Do not hide such failures with automatic turn retries or classify them as a
successful reconnect merely because the assistant says the connection is ready.

`node scripts/smoke-codex.mjs --hot-reload` separately characterizes Codex 0.180.0:
the reload request is accepted, but direct calls on the active connection and a
new same-workspace thread still see its startup snapshot. No model turn is run;
this is a negative compatibility check, not a claim of successful Codex hot reload.

### Local acceptance evidence

The model-driven runs passed with installed PI 1.6.0 / pi-mcp-adapter 7.0.1
(`deepseek/deepseek-flash`) and OpenCode 2.6.6 (`ibm-opencode/gpt-6-luna`). Each
client passed personal-only, work-only and unbound scenarios against both the
built checkout runtime and the separately installed `memory-server@0.7.1` runtime.
Validation uses native tool results, matching write/search/context IDs and
synthetic persisted data, not the model's final success claim. This is evidence
for those versions and scenarios, not a guarantee for pooled/live UI sessions.

For a running OpenCode instance, inspect `opencode api skill.list` and
`opencode api mcp.list` with `--param 'location[directory]=/absolute/workspace'`.
Check the selected memory skill paths/content, not another package copy. A
`connected` transport still does not prove its bound workspace or permissions.

## DSH native CLI

DSH has a real one-shot CLI, not only Web. Use an installed CLI matching its
profile packages; set `DSH_BIN` if it is not on PATH:

```sh
DSH_BIN=/absolute/path/to/dsh node scripts/smoke-dsh.mjs --no-model
DSH_BIN=/absolute/path/to/dsh node scripts/smoke-dsh.mjs
```

The first command boots the actual headless profile with an isolated native
driver plugin, replacing only its one-shot model runner. It creates a real
Agent/Session, dispatches through `ctx.tools.execute`, registers the standalone
server through `dsh-mcp-manager/server` and invokes the native manager restart.
It verifies 13 tools, frozen unbound/bound snapshots, reconnection, write/read
IDs across connector restart, authorized binding, denial of a registered forbidden
vault, native brain/checkpoint loading and fresh skill body after a file edit.
It performs zero model calls and does not read the real credentials file.

The second command keeps the normal headless model runner and asks it to load
the skills and perform a synthetic checkpoint. Its control tool only drives the
fixture's onboarding/reconnect and skill edit; it cannot edit real registries.
On this installation it reads non-secret route/model metadata from the Web
profile and references DSH's existing credential provider without copying keys.
An initial HTTP 401 was resolved by an explicitly authorized credential repair,
outside this test. The subsequent model run exposed empty strings for unused
optional arguments: `get_context` failed and no fact was stored. That failure
was not counted as a successful checkpoint. The rebuilt checkout passed the
same model-driven sequence with `ibm-opencode/gpt-6-luna` and `gpt-6.2-sol`
after the optional argument contract fix below. A stricter repetition with
`gpt-6-luna` skipped the checkpoint's required pre-write duplicate search, despite
successfully storing and recalling one fact; the smoke now explicitly rejects
that omission. A bounded comparison reproduced it once in three baseline runs
(2/3 passed). The revised checkpoint explicitly distinguishes `get_context`
from actual duplicate-search results and stops capture if that search fails;
all three subsequent runs passed without changing the smoke prompt or assertions.
This is observed improvement, not a statistical guarantee of model behavior.
Version 0.7.2 includes the contract fix and skill clarification; 0.7.1 contains neither.
Authentication response bodies are omitted from the failure report. No guard
is disabled to accept optional memory bundles on an unsupported native DSH SDK.

Both commands use temporary DSH homes, workspaces, skill copies and vaults; the
real Web profile and memories are not modified. Native no-model checks passed
with DSH 0.4.0-rc.2 against both checkout and installed server 0.7.1. They do not
automate Web UI controls. The no-model check does not prove instruction following;
the model check records an observed execution, not deterministic model behavior. See
[hot-reload.md](hot-reload.md#dsh-cli-y-conector-nativo).

`DSH_SOURCE_HOME` selects the source installation home (default `~/.dsh`);
`DSH_SKILLS_ROOT` overrides its installed memory skill directory. Model mode
accepts `DSH_SMOKE_PROVIDER` and `DSH_SMOKE_MODEL`, defaulting to
`ibm-opencode` / `gpt-6-luna`. `MEMORY_SERVER_BIN` selects the tested runtime.
The model test selects the first reasoning effort advertised by that configured
model, rather than assuming every model supports `off`. Rebuild assets with
`pnpm bundle` before testing Python source changes through a packaged CLI.
`DSH_SKILLS_ROOT="$PWD/packages/memory-mcp/skills"` tests the checkout's skills
instead of the installed copies, without changing the real installation.

### DSH Web browser validation

```sh
DSH_BIN=/absolute/path/to/dsh \
DSH_SKILLS_ROOT="$PWD/packages/memory-mcp/skills" \
DSH_SMOKE_MODEL=gpt-6.2-sol node scripts/smoke-dsh.mjs --web
```

This is an interactive fixture launcher, not an automatic acceptance result.
It boots the real Web UI on a random loopback port with two temporary workspaces,
an isolated registry/vault, copies of brain/checkpoint, and a `memory-smoke`
preset limited to skills, memory MCP and the synthetic control tool. Native
workspace-registry calls seed A/B; the browser then selects them through the UI.
The profile's ordinary OS directory picker is not part of this test.

The provider key resolves through DSH's native credential service and reaches
only the child environment. The Web authentication store is temporary, not the
user's credential file. `webLoginURL` is a one-use loopback redirect to DSH's
native launch-token exchange, so the launch token is not printed. This is not
a test of the authentication subsystem. The driver plugin is syntax-checked
before boot and emits a `ready` evidence record; a missing driver is not a pass.

Observed in the actual browser with DSH 0.4.0-rc.2 and `gpt-6.2-sol`:

1. Select A and invoke brain: one `setup_required`, no fallback or writes.
2. As a separate fixture-administration turn, invoke
   `synthetic_memory_control({action:"prepare"})`, then brain. The control checks
   unbound/stale snapshots and invokes native `mcpManager.restart`; the same
   browser chat resumes with the correct binding and its earlier history.
3. Request one checkpoint: load the real copied skill, one project-scoped
   search bounded to 20, then exactly one fact. Retain the native receipt ID.
4. Invoke the fixture's `revise`, then load brain again: the updated skill body
   and the same stored entry ID are returned without restarting the harness.
5. Repeat the checkpoint with no new information: no additional writes.
6. Create a new session with B selected in the UI: checkpoint sees A's binding
   and refuses to search or write. The connector does **not** rebind to B.

Calls/results are captured by native tool middleware, separately from model
claims. While the fixture is running, save its first metadata record and the
JSONL rows at the printed `evidence` path as a JSON object `{ "meta": ..., "rows": [...] }`.
Then run `node scripts/verify-dsh-web.mjs /path/to/evidence.json`. It verifies
the actual ordered calls, receipts, read-back ID, duplicate suppression and the
absence of B writes. Browser observations, including the refusal text and old
chat history, remain a separate required part of the procedure. `Ctrl-C` cleans
up the launcher, Web process, bridge, temporary credentials and vaults.

This validates the real UI with an isolated native-tool preset and the checkout
runtime. It does not certify the user's standard preset, optional DSH bundles,
an ordinary UI reconnect button, or published 0.7.1 with the new contract.
The tested reconnect is the native API invoked by the fixture control, not a
browser refresh. A process-global Web connector needs an explicitly configured
connection for a different workspace; selecting another UI project is not one.

### Optional MCP arguments

Optional tool fields accept `null` as the equivalent of omission. Required
fields retain their original non-null schemas; a required null is rejected.
This permits model clients that fill every declared field to express defaults
without inventing empty strings or selecting a different project/vault.
Empty strings remain invalid where a non-empty value is required, and invalid
arguments return an `invalid_arguments` tool error rather than an internal
JSON-RPC failure. It does not change connection identity or authorization.

`test_mcp_null_optional_arguments_preserve_defaults_and_permissions` checks this
over actual MCP stdio: schema, default binding, write/recall identity, required
null rejection, safe default dry-run for tag edits, forbidden vault denial,
conflict blocking, identity-argument rejection and connection health after
invalid arguments. DSH's model smoke also rejects any failed tool result,
requires the pre-write duplicate search and verifies exactly two default-scope
recalls, not only the final fact.

## Native acceptance before claiming client support

For Codex, PI, OpenCode and DSH separately, record the client version, selected
skill source, effective MCP definition, test level and result. Use the native
catalog/API where available; inspecting an arbitrary copy on disk is insufficient.
Mocked adapter registration, native catalog discovery, transport connection and
successful model-driven use are different levels of evidence.

1. Start in a synthetic workspace with no binding: expect `setup_required` and no vault fallback.
2. Bind it explicitly. The existing connection must remain unchanged. Reconnect
   that memory server, then check `get_context({})`: workspace, project, default
   vault and read/write permissions must match before any write test.
3. Start a separate work workspace and confirm that identity does not leak between
   sessions, pooled connections or UI project selections.
4. In a newly bound, empty project, an explicitly requested thematic query may
   find other projects only inside read-authorized vaults. It must not silently
   acquire work-vault access to answer a professional-profile request.
5. Verify manual capture with synthetic entries and returned IDs. No automatic
   Git commit, profile replacement or extra background capture is permitted.

`setup_required` describes the connection snapshot, not necessarily the current
registry. If already bound, reconnect rather than registering repeatedly. Changing
skills, calling `ping`, starting another chat that reuses a server, or passing a
different project argument does not prove reconnection. DSH Web keeps one binding
per Web process; changing a project in its UI is not a new MCP connection.
