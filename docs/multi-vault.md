# Workspace-bound vaults and fast recall

Routing is opt-in. Without `MEMORY_VAULTS_CONFIG`, `MEMORY_PATH` and the
single-vault tools keep their existing behavior. No installed vault is moved,
registered, split, or reindexed automatically.

## Independent local installation

The runtime and the knowledge are separate. A practical local layout is:

```text
~/.config/dsh-memory-vault/vaults.json
~/.local/share/dsh-memory-vault/server/      # shared runtime, not a vault
~/.local/share/dsh-memory-vault/skills/      # native OpenCode skills
~/.local/memories/vaults/personal/
~/.local/memories/vaults/trabajo/
~/.local/memories/vaults/revision/           # optional restricted historical review
~/.local/memories/backups/
~/.local/memories/migration-work/
```

The review vault is a restricted retention/access scope, not another topic index.
Do not grant it to ordinary workspaces until its entries have been reviewed.
There is no global content database; every vault owns its Markdown, vocabulary
and SQLite index. Profiles use `projects/<project>/profiles/profile.md`, including
their stable ID, creation and update dates.

Version 0.7.1 provides the host-independent `memory-vault` executable in
`packages/memory-server/bin/memory-vault.mjs`. After bundling, Codex can run it
directly with `serve --registry /absolute/vaults.json`. The PI/OpenCode adapters
use the same `server/runtime.mjs` entry point; published 0.6.0 adapters still use
the older direct-uv startup. See the [standalone guide](../packages/memory-server/README.md).

For Codex, configure its normal MCP transport to run `node` with the absolute
runtime executable path and registry argument/environment. Keep any existing
skills plugin separate: native `memory-vault:brain` and `memory-vault:checkpoint`
remain available through the skills selector; no skills plugin is required for
ordinary MCP tool calls. Reinstall skills through the native
plugin manager rather than editing installed caches. Reconnect the MCP server
after updating a transport or binding. A new chat can reuse an existing server
process, so opening another chat alone does not guarantee a fresh binding. If
the client has no per-server reconnect, finish active work before fully exiting
and restarting the client. Existing chats can use the new connection when resumed.

For OpenCode V2, use a local `memory-server` entry with `cwd: "."`, `pool: false`,
`codemode: false`, and the same command and registry environment. The launcher
captures the caller workspace before starting Python in the runtime directory.
Register the installed skill directory through the native `skills` setting;
`commands.brain` and `commands.checkpoint` can invoke those skills. Preserve
unrelated providers, credentials, plugins and permission settings. Some OpenCode
versions reject local tarballs in `plugin add`; native MCP/skills/commands settings
do not require publishing or replacing any existing plugin.

An upgrade of a live installation also needs a final consistent capture. Old
connections cannot change their identity in place: reconnect clients, and prevent
legacy writes after cutover so they cannot silently create divergent histories.
Keep snapshots and original data. Read-only guards on retired indexes are not an
OS sandbox and do not replace explicit client reconfiguration.

## Organization and permissions

- A **vault** is an independent privacy, ownership, backup, or retention scope.
- A **project** is a context inside a vault: repository, investigation, trip.
- **Tags** describe topics. They never create vaults or authorize access.
- A **workspace binding** selects a project, default vault, and explicit
  read/write permissions. These are fixed for the lifetime of an MCP connection.

Use a few independent vaults, not one vault per topic. For example, keep
`travel/japan` and the `budget` tag in a personal vault unless that trip genuinely
needs different sharing, retention, or access. New vaults require explicit local
administration and a description of what makes their scope independent.

Workspace association is **not** a ban on exploring other projects. Ask explicitly,
for example: "Search my other authorized projects for what we learned about
caches." The router can search those projects and other authorized vaults.
It never discovers or queries an unauthorized vault, even when asked to search
"everything". Access changes require administration and reconnection.

This is an MCP authorization boundary, not an OS sandbox. An agent with unrestricted
shell/filesystem access can bypass MCP and read files its OS account can read.

## Explicit setup

Use the server's Python environment. Paths below are examples; choose your own
absolute roots. The CLI never exposes management tools to the ordinary MCP agent.

```sh
python memory-vault-server/cli.py vault add personal \
  --path /absolute/existing/personal --description 'Private personal knowledge'
python memory-vault-server/cli.py vault add shared \
  --path /absolute/new/shared --description 'Knowledge deliberately shared between projects' --create
python memory-vault-server/cli.py workspace bind /absolute/repository \
  --project org/repo --default personal --read personal shared --write personal
python memory-vault-server/cli.py vault list
python memory-vault-server/cli.py workspace show /absolute/repository
```

The default registry is `~/.config/dsh-memory-vault/vaults.json`. Pass
`--config /absolute/config.json` **before** the subcommand to use another registry.
Creation refuses an existing target, does not copy runtime data, and uses the
bundled starter. Registration does not overwrite an existing vault ID. Binding
an existing workspace explicitly replaces its permissions, effective after reconnect.

```json
{
  "version": 1,
  "vaults": {
    "personal": {"path": "/absolute/personal", "description": "Private personal knowledge"},
    "shared": {"path": "/absolute/shared", "description": "Approved reusable knowledge"}
  },
  "workspaces": {
    "/absolute/repository": {
      "project": "org/repo",
      "default_vault": "personal",
      "read_vaults": ["personal", "shared"],
      "write_vaults": ["personal"]
    }
  }
}
```

Vault roots cannot overlap. Bindings match canonical absolute directories exactly;
a moved repository, new worktree, or child workspace needs an explicit binding.
There is no basename or nearest-parent permission inference. Metadata in the
registry routes requests; memory bodies remain in their own vaults.

## Connect clients

Configure these two environment variables on the **MCP server process**:

```sh
export MEMORY_VAULTS_CONFIG="$HOME/.config/dsh-memory-vault/vaults.json"
export MEMORY_WORKSPACE=/absolute/repository
node /absolute/server/runtime.mjs
```

OpenCode and PI translate both variables from the canonical server spec. DSH's
patch forwards them as well. They must identify the actual workspace; the server
does not infer it from its own cwd, which launchers may change to the server folder.
An existing manual MCP definition still wins and must forward the variables itself.
Installing a newer runtime does not switch an existing `MEMORY_PATH` connection
into router mode. Check global and project-level MCP definitions and user skills:
an older project override can still launch the legacy server or pin its cwd to
the server directory. Preserve the actual session cwd (or forward it explicitly
as `MEMORY_WORKSPACE`), configure the registry, and reconnect. Do not copy vaults
or change bindings merely to repair a stale client definition.
Use separate connections/profiles for different workspaces. In DSH, automatic
capture refuses sessions whose root differs from the pinned connection.

For Codex, use a cwd-preserving launcher that captures the session directory
before starting Python in the server directory, forwards `MEMORY_VAULTS_CONFIG`,
and sets `MEMORY_WORKSPACE` to that session directory when not explicitly configured.
Upgrade the runtime server before enabling routing. Update custom skills at their
source and reinstall the plugin; do not edit generated plugin caches. User-level
skills can override packaged skills, so check which `brain` is actually active.

An unknown workspace returns `setup_required` without opening a vault. The skill
stops that invocation without retrying with a project, running other memory tools,
or inspecting the filesystem, Git or configuration. It asks for an independent
scope only if not already chosen and offers CLI binding as a separate action.
If the workspace was already registered, reconnect instead of registering again:
the connection retains the binding snapshot from its startup, including a missing
binding. Legacy fallback is only for an absent `get_context`, never a tool error.
An empty project or empty search is not an onboarding
failure and never creates a vault. Invalid router configuration fails closed;
it never silently switches back to the legacy vault.

## MCP contracts

`get_context(project?, query?)` returns a compact packet in one call. In router
mode the bound project is the default; in legacy mode supply a verified project.

- Without `query`, recall only that project: profile, conventions, decisions,
  facts, learnings and recent context/ideas. The profile's absence is explicit.
- Supply `query` only for an explicitly requested thematic/cross-project search.
  Related results can come from any read-authorized vault. Groups retain their
  origin; BM25 scores from separate SQLite databases are not compared globally.
- Entries carry `vault_id`, `project`, `entry_id`, type and update time. The
  serialized packet is at most 12,000 Unicode characters, not an estimated token
  count. Content excerpts and omitted results are marked as truncated.
- The server calls no LLM. The existing harness synthesizes the packet. Fast
  recall does not assert that stored memories still match current Git/code/docs.
- The bundled `brain` uses this path and stops; deeper verification is explicit.
  Its packet already contains the profile. Truncation is an expected compact
  response, not a trigger for `get_profile`, exports or additional searches.
  The older procedure lives in `brain/references/legacy.md`, loaded only when
  `get_context` is absent. Local workspace instructions should not require the
  obsolete profile/search/export loop. External antecedents require an explicit
  request, including in legacy mode.

Existing data tools accept an optional `vault_id` in router mode; omission selects
the default. Their response formats are unchanged. Read and write authorization
are checked separately, including profiles, Sources, exports and tag maintenance.
Read tools advertise MCP read-only, non-destructive, idempotent, closed-world
annotations so clients can classify them without treating recall as a write.
These hints never grant vault access or override an explicit client approval policy;
write tools are not marked read-only.
Search and tag queries reject non-string filters rather than silently widening
them. The MCP search limit is enforced as an integer from 1 to 200; full project
exports keep their separate, unbounded contract.
Sources are global **within their selected vault**, not globally shared between vaults.
Tag-maintenance previews require write authorization too. Tool arguments cannot
change connection identity or grant permissions. `ping` reveals no vault contents.

If a memory appears to belong to a different independent scope, the agent asks
before writing. `routing_conflict: true` blocks a write. Automatic extraction
marks uncertain entries and leaves a conflicted batch pending rather than routing
it by tags. This is not infallible semantic classification. Configuration changes,
an unknown binding, or a different workspace pause capture without advancing its
cursor. Reconnect/start a fresh session; existing session history supports a later
manual checkpoint. There is no new durable queue.

## Copy-only historical migration

First test backups and migration on copies. To capture a baseline without
disconnecting clients, use online backup:

```sh
python memory-vault-server/vault_ops.py backup --vault /absolute/live-vault \
  --dest /absolute/external/backups/baseline --online
```

Online backup holds the same advisory lock as cooperating MCP writers, which
remain connected but wait to write. SQLite uses its online backup API. File
hashes before, during and after the copy, plus the database change counter,
must match; detected concurrent changes abort without a restore manifest.
This requires OS file-lock support and does not coordinate arbitrary editors
or old writers that ignore the lock. Preserve the verified baseline and restore
another copy for assignments, reconciliation and rehearsal. A baseline covers
one vault at a time, not an atomic snapshot across several vaults. Local backups
on the same disk do not protect against disk failure.

Stop **all** writers to the affected copies before restore or migration apply;
the live clients do not need to be stopped when only isolated copies are changed.
Inventory is
administrative and may list every project/ID, but never emits memory bodies:

```sh
python memory-vault-server/vault_ops.py inventory --vault /absolute/source-copy
```

Create one approved manifest per batch. The destination must already be a vault
with compatible type definitions. A project includes its OKF profile and stable identity.
Legacy SQLite-only profiles must first be materialized on a verified source copy
using `MemoryStore.materialize_profiles()`; this preserves every original entry row.

```json
{
  "version": 1,
  "source": "/absolute/source-copy",
  "destination": "/absolute/destination-copy",
  "projects": ["org/repo"],
  "entry_ids": [],
  "exclude_entry_ids": [],
  "source_ids": [],
  "files": [],
  "tag_metadata": []
}
```

Use `entry_ids`/`exclude_entry_ids` for mixed-project exceptions. Sources require
explicit `source_ids`. Original binary/text attachments require explicit
vault-relative `files` under `raw/` (not Markdown entries). Include all originals
referenced by selected sources; check links in the rehearsal before cutover.
IDs, timestamps, rows and Markdown bytes are preserved, not regenerated or merged.
Missing file mappings or DB/Markdown divergence require reconciling a verified
copy first. Path, identity, vocabulary and type conflicts abort the batch.

Only tags used by selected rows are registered. Descriptions/aliases from the
source vocabulary are copied only for canonical names explicitly approved in
`tag_metadata`; unrelated metadata is not carried between scopes. Historical
noncanonical tags remain on their entries, without becoming new canonical tags.

```sh
python memory-vault-server/vault_ops.py migrate --manifest /absolute/batch.json
python memory-vault-server/vault_ops.py migrate --manifest /absolute/batch.json \
  --apply --ack-writers-stopped --backup-root /absolute/external/backups
```

The default is a dry run. Apply snapshots source and destination, rechecks the
plan under the destination lock, copies missing files and rows, verifies bytes,
rows and integrity before commit, and rolls back new data on failure. Repeating
an identical batch is idempotent. Sources are never deleted. These safeguards
do not replace stopping writers or protecting backups; the command cannot stop
other clients for you. Keep backup directories outside both vaults.

After successful rehearsal and explicit approval, bind clients to the separated
vaults and disconnect the mixed historical source from normal routing. Retain it
as a recovery copy. Isolation is incomplete while any old client still connects
to the mixed source. A rollback restores a verified snapshot into a clean directory;
Git alone does not restore SQLite profiles.

## Validation

Run `test_routing.py` and `test_migration.py` with the server environment and
`PYTHONDONTWRITEBYTECODE=1`, plus the existing storage/retrieval tests and package
suite. All new tests use temporary synthetic vaults, including real MCP stdio
authorization tests. Metrics log elapsed handler time and response size, never
query text or memory bodies. Benchmark handler, startup and LLM time separately;
one MCP call is not a guarantee of a particular end-to-end model latency.
