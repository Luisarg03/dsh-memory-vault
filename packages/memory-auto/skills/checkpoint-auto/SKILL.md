---
name: checkpoint-auto
description: >-
  Explains and steers the automatic memory capture that the memory-auto plugin runs: the
  git-commit, compaction, idle and session-end triggers, what an injected [memory-checkpoint]
  prompt means, and the in-process digest that writes entries on its own. Use when the user asks
  "what is [memory-checkpoint]", "why did you save that", "how does automatic memory
  work", or wants to tune or disable it. Not the capture procedure itself — that is
  /checkpoint.
whenToUse: "/checkpoint-auto — what the automatic capture does, and its knobs"
---

# Automatic capture (memory-auto)

Installing this skill or the standalone MCP server does not activate automatic
capture. The behavior below applies only when the separate `memory-auto` plugin
is installed, compatible with the DSH host, and enabled. Without that plugin,
use an explicitly requested `/checkpoint`; do not emulate hooks or background jobs.

## Routed connections

With `MEMORY_VAULTS_CONFIG`, `MEMORY_WORKSPACE` pins one workspace per connection.
An unbound/different workspace or changed routing configuration pauses capture
without advancing its pending cursor; configure explicitly and reconnect/start
a fresh session. The confirmed binding selects the project; no basename fallback.
Entries marked `routing_conflict: true` wait for user confirmation without being
written. Tags never select another vault. This is a safety signal, not a promise
of infallible semantic classification. Existing session history remains the source
for a later manual checkpoint; no durable background queue is created.

This plugin captures memory **without being asked**. This skill explains what it does and
how to steer it. The writing procedure itself lives in `/checkpoint` — same entry types,
same selection rules; load that one to actually write entries.

## Triggers

| Trigger | Fires when | What happens |
|---|---|---|
| git commit | a tool call runs a git commit | queues a `[memory-checkpoint]` prompt for the next step |
| Compaction | the session compacts and activity exists | queues a `[memory-checkpoint]` prompt for the next step |
| Idle | the session goes idle with activity | digests directly, no prompt |
| Session end | the session is disposed, or the plugin unloads | digests directly, no prompt |

A queued checkpoint reaches the agent on the next step as injected user context whose first
line carries the marker `[memory-checkpoint]`. The idle and session-end paths do not queue
anything: the plugin runs the digest itself.

## The digest

Beyond prompting, `memory-auto` can digest the session itself: it calls the harness's own
LLM service (`ctx.llm` — the credentials the session already uses, no external CLI, no
stored keys) over the transcript and writes the resulting entries. Its activity shows up
as `[memory-auto] …` lines.

Capture uses a verified local project. A workspace change after activity, remote host,
or mixed session history pauses capture; start a fresh session in the destination project.
Idle and closure do not digest the same range twice. For long transcripts the digest keeps
the opening and latest work and reports omissions. Unload gives pending captures up to
four seconds; forced process termination may still lose a pending capture.

## Duplicate avoidance

Automatic and manual capture write to the same vault. Always search before writing — that
is step 3 of `/checkpoint`. A manual `/checkpoint` right after an automatic one should
normally add nothing: say so instead of writing a second copy of the same thing.
Reuse the binding, actual `search_memory` results for the same project/topic,
and known tags across candidates. A `get_context` packet does
not replace the duplicate search. Do not write if that required search fails.
Successful MCP writes complete capture; Git is optional and
requires an explicit commit request. Do not run read-back searches for every
successful write unless the user requests verification or a receipt is invalid.

## Knobs

Configuration lives in the plugin's composition row (`cordis.patch.yml`, or the profile
patch), not in this skill:

| Field | Default | Effect |
|---|---|---|
| `enabled` | `true` | master switch for automatic capture |
| `provider` / `model` | `deepseek-official` / `deepseek-v4-flash` | LLM target for the in-process digest |
| `maxTokens` | `2048` | digest response budget |
| `minTranscriptChars` | `200` | sessions with less transcript than this are not digested |
| `memoryPath` | env, else `$HOME/.memories` | where the vault lives |
| `serverDir` | env, else `$DSH_HOME/memory-vault-server` | where the vault server lives |

Turning capture off is a config change (`enabled: false`), not a skill change. State what
you changed and where.

## When a checkpoint prompt arrives without this skill's procedure

Follow the prompt's own instructions. It carries the entry vocabulary and the selection
rules precisely so it works with no skill loaded — do not improvise entry types.
