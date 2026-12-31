---
name: checkpoint
metadata:
  memory-vault-contract: workspace-binding-v1
description: >-
  Capture what a session produced into the memory vault as decision, fact, learning and
  convention entries through the memory plugin's tools, with bounded preparation calls. Use when
  the user invokes /checkpoint, says "save this session", "run the checkpoint", "remember
  this", or when a memory-auto [memory-checkpoint] prompt arrives.
whenToUse: "/checkpoint [topic] — with no argument it reviews the whole session"
---

# Checkpoint — capture the session

For a non-empty checkpoint, verify the binding, search for duplicates, then
write. A `get_context` packet is not a duplicate-search result, even when empty.
Before the first `store_*`, obtain `search_memory` results for this topic and
confirmed project, or reuse actual `search_memory` results already available
for that same topic and project. An explicit request to save one fact does not
waive this step. If the required search fails, stop capture instead of writing.

## Router mode

When routing is configured, reuse the binding already returned by `get_context`
in this connection. Only if unknown, call `get_context({})` once. Use its project and default vault for ordinary
writes. Other authorized projects remain searchable when explicitly requested;
an explicit `vault_id` selects only an already authorized destination.
Before any search or write, check `binding.workspace`, `binding.project` and
`binding.default_vault` against the intended workspace and privacy scope. If
the binding is wrong, stop and reconnect from the correct workspace; changing
`project` or `vault_id` cannot repair it. A changed session directory or Web UI
project does not rebind the connection. If routing was expected but no `binding`
is returned, stop and request a separate configuration fix and reconnection.
Use legacy single-vault mode only when it was explicitly intended and confirmed.
If a memory belongs to another privacy scope or its destination is uncertain,
ask the user before writing. Tags never grant access or create a vault.
On `setup_required`, stop this invocation immediately. Do not retry with other
arguments or tools, inspect the filesystem, or write memories. If the user has
already registered the workspace, request reconnection; otherwise offer explicit
CLI administration as a separate action. Do not fall back to the legacy global
vault. Do not discover a filesystem vault or run Git during an ordinary checkpoint.
Git operations require an explicit commit request and a confirmed administrative path.
In router mode, use the bound project and skip legacy project/path discovery.
Use the actual tool names exposed by the client's `memory-server` catalog.
Profiles are OKF Markdown too; use `store_profile`, never write their files by hand.
Capture project-specific technical context in profiles; never replicate a personal
biography across work vaults. A decision should concisely state its context, choice,
reason and material trade-offs, not only what changed.

Resolve the actual server and tool names from the host's catalog; native tools
and documented MCP proxies can expose different names. Never invent a prefix.
Write into the vault through those tools. Never edit `memory.db` or the entry Markdown by hand: the tools keep
the Markdown source and the derived index in sync.

The `memory-auto` plugin runs this **same** procedure automatically — that is what its
`[memory-checkpoint]` prompt asks for: same types, same selection rules. If the request
arrived as `[memory-checkpoint]`, this is the path. Do not write the same thing twice:
search first (step 3).

## 1. Resolve the project

Use the confirmed connection binding, not a folder name or a vault path from
an older skill. Only if `get_context` is absent and legacy single-vault mode was
explicitly confirmed, reuse a project already confirmed by the user or an
existing `Memory project:` instruction. Unknown or ambiguous? Ask before writing.
Do not list vault directories, infer a key from the repo basename, or silently
create a new project to compensate for a missing or incorrect connection.

## 2. Decide what qualifies

| Type | Tool | What goes in |
|---|---|---|
| **decision** | `store_decision` | Architecture or design choices, **and why**. Pass `openspec_change_id` when the choice came from a change |
| **fact** | `store_fact` | Stable, verifiable statements: versions, constraints, paths, endpoints. `confidence` 0.0–1.0 |
| **learning** | `store_learning` | Non-obvious lessons, debugging insights, a solution that cost effort |
| **convention** | `store_convention` | Agreed style rules, naming patterns, standards |
| **source** | `store_source` | External references (article, transcript, PDF, video, link), stored under `raw/`. Immutable per URL |

**Do not store:** greetings, acknowledgements, restatements of the request, or anything you
cannot ground in this session. Few high-signal entries beat many weak ones. If nothing
qualifies, say so and write nothing — an empty checkpoint is a valid outcome.

## 3. Search before writing

`search_memory` on the topic first. Deduplication is a hash of
`(project, entry_type, content)` over normalized content: resending the same text with
different casing **updates** the existing entry; changing one word creates a **new** one.

Use one bounded `search_memory` call for the checkpoint topic, not one per entry.
Scope it to the confirmed project with `max_results: 20`. Reuse actual
`search_memory` results for the same project and topic already available in this
session, not a `get_context` packet. Only search again for a specific ambiguity.
Sources require a separate `entry_type: "source"` search without `project`.

Then consult the tag catalog once for the whole checkpoint — never dump it whole:

- `list_tags` with a `query` for the session topic (bounded, default limit 20) to find reusable tags and aliases.
- Reuse a known tag or alias whenever one fits the concept.
- Coin a NEW lowercase-kebab tag for any concept none covers. Ordinary new tags need **no approval** and never block the write: the server normalizes aliases and records newcomers centrally.

If the session already provides relevant catalog tags, reuse them without another
`list_tags` call. An empty checkpoint requires no preparation calls or writes.

## 4. Write

- `content`: **one paragraph** — no headings, no lists, no markdown structure.
- `tags`: lowercase-kebab, at least one (`architecture`, `python`, `testing`, `ci`…). Send them as chosen: the server returns the final `tags` plus `new_tags`.
- `confidence` only has an effect on `store_fact`; the other tools accept and ignore it.
- Re-storing identical content **unions** the new tags with the stored entry (Markdown and index stay in sync); sending `tags: []` never erases existing tags.
- `store_profile` is **not** used here: it replaces a project's whole profile entry
  (also stored as OKF Markdown). The profile layer has its own procedure.

Merge duplicate candidates before writing. Independent `store_*` calls may run
in parallel when the client supports it; do not resend the same candidate twice.
Use each successful store response as the receipt: retain its exact `id`,
`created`/`updated`, `tags` and `new_tags`. Do not search again to verify a receipt
unless the user requests read-back verification or the response is missing/invalid.
Report partial failures honestly. Do not retry successful writes after another
entry fails; retry an uncertain write only with the exact same payload so the
server's content-hash deduplication remains effective.

## 5. Close

Successful MCP writes complete the checkpoint; Git is optional. Do not commit
unless the user explicitly asks. A vault need not be a Git repository: do not
initialize one. Skip filesystem discovery, status checks and Git entirely in the
ordinary path. If a commit is requested, confirm the administrative vault path,
check its exact repository root and pre-existing changes, and stage only reviewed
checkpoint files. Never use `git add -A`. Follow the vault's own commit convention
and do not push unless asked.

Ordinary budget for N entries: N store calls, at most one topic search and one
tag-catalog call, plus one `get_context({})` only if the binding is unknown.
Reuse known context, search results and tags; do not export memories, inspect Git,
or run read-back searches merely to close the checkpoint.

Report 5–10 lines: what was written (tool + description), for each entry which tags were
reused vs new **as the store response actually reported them** (never claim a tag is new
when the response normalized it to an existing one), what was left out and why, and
what could not be verified.
