# Memory retrieval performance

## Checkpoint receipts and stable identities

No-query search, tag-filtered search, export and context now return the stored
entry ID rather than a filename slug. The Markdown body and tags remain live:
identity resolution does not replace scans with stale indexed content or write
to the vault. Existing file mappings take precedence; entries indexed before
those mappings existed fall back to their content-hash identity. Unindexed files
keep their filename IDs. No migration or production reindex is required.

Identity resolution runs after filtering, sorting and limiting, in batches of at
most 200 results. Context no longer performs one identity query per returned
entry, and full-text results already carry their indexed IDs.
The bounded per-connection identity cache checks SQLite `data_version` and
`total_changes` so another writer, a rebuild, or a write on the same connection
invalidates it. Reads inside a transaction do not populate the shared cache;
rolled-back identities cannot survive. Markdown changes still invalidate the
existing parse cache independently. Benchmarks clear both caches for cold probes.

Manual checkpoint preparation reuses a confirmed binding, relevant search
results and known tags. For N entries, the ordinary procedure uses N store calls,
at most one scoped topic search and one catalog request, plus one `get_context`
only if the binding is unknown. Successful store responses are the receipts;
read-back is explicit or reserved for missing/invalid responses. Git is opt-in,
never a prerequisite for persistence. File paths must not be inferred from UUIDs.
These call budgets do not estimate model latency or guarantee client scheduling.

Validation on 2026-12-29 compared the pre-change workspace snapshot (including
its existing uncommitted work) with the fix. The synthetic 1,000- and 4,800-file
ABBA runs preserved all 17 complete ordered legacy responses and left frozen
fixtures unchanged. UUID consistency is separately covered across stores,
scans, FTS, exports, context and MCP retag previews; the former filename-ID bug
is intentionally corrected rather than preserved.

A second 4,800-file / 600-scoped-file ABBA probe was pinned to one CPU, with
200 warm and nine cache-empty samples per operation per run. Values below are
medians of the two run statistics for each version, in milliseconds:

| Operation | Warm p50 before / after | Warm p95 before / after | Cache-empty p50 before / after |
|---|---:|---:|---:|
| Global scan | 14.026 / 13.190 | 24.364 / 17.710 | 84.994 / 79.249 |
| Project scan | 1.853 / 1.811 | 2.190 / 2.048 | 10.916 / 11.013 |
| Project export | 2.384 / 2.342 | 3.070 / 2.484 | 10.164 / 11.405 |
| Default context | 2.069 / 1.966 | 2.151 / 2.029 | 10.068 / 10.289 |
| Thematic context | 2.326 / 2.354 | 2.380 / 2.645 | 2.332 / 2.410 |

Default context used 20 SELECTs before and nine cold / three warm after;
thematic context used 14 before and five after. These counts exclude PRAGMAs.
The cache also avoids repeated identity hashes and lookups. The timing gain is
modest and tails vary: cold export added about 1.24 ms, and an earlier unpinned
run showed a slower global scan. This is a correctness repair plus a deterministic
call-count reduction, not evidence of a universal retrieval speedup. No timing
assertions or hardware-dependent gates were added to CI. Manual checkpoint
wall time and model inference were not benchmarked.

## One-call context and workspace routing

The router adds `get_context` without changing the existing tools' response
contracts. Comparison against pre-routing commit `42ce389`, on 4,800 synthetic
memories / 53 projects / 600 scoped files, preserved all 17 complete ordered
responses and left the frozen fixtures/source snapshots unchanged.

The longer validation used ABBA, two runs per version, 200 warm samples, 15
cache-empty samples and three stdio launches per run, pinned to one available
CPU. Runtime: Python 3.14.10 / SQLite 3.55.0. Per-candidate-run results:

| New context handler | Run 1 | Run 2 |
|---|---:|---:|
| Warm p50 | 2.005 ms | 2.002 ms |
| Warm p95 | 2.031 ms | 2.028 ms |
| Cache-empty p95 | 10.448 ms | 10.328 ms |
| Response characters | 11,469 | 11,469 |
| MCP calls for normal recall | 1 | 1 |

These context timings exclude model synthesis, client orchestration and startup.
They measure bounded workspace recall, not an equivalent replacement for the
older three-call global exploration workload. Explicit thematic exploration
remains available, but is not run by default.

The legacy paths did not show a >10% warm-p95 regression repeated in both
candidate replicas. Tail variance is real: global scan p95 was 12.54/13.10 ms
before and 16.58/13.07 ms after, while p50 was 11.59/11.52 and 11.64/11.69 ms.
Do not interpret a single noisy p95 or the new bounded scope as a universal
speedup. CI checks correctness, not hardware-dependent timing.

To repeat against a specific pre-change version:

```sh
cd memory-vault-server
PYTHONDONTWRITEBYTECODE=1 .venv/bin/python benchmarks/bench_retrieval.py \
  --baseline-ref 42ce389 --fixture large --iterations 200 --cold-iterations 15
```

The report includes candidate-only `get_context` timing/call-count/size fields,
separate from the 17 legacy parity checks. Pin the benchmark process to an
available CPU when investigating noisy tails. Use only its generated fixtures;
the harness accepts no production-vault path.

## Reproduce

From the repository root, use the locked Python dependencies and Git history
containing `v0.3.2` (`2d3a7e6`). The harness compares that release with the
current server sources. It accepts **no vault path** and creates only synthetic
fixtures in its own temporary directories.

```sh
cd memory-vault-server
uv run --locked python benchmarks/bench_retrieval.py --fixture small \
  --iterations 60 --cold-iterations 9 > /tmp/memory-retrieval-small.json
uv run --locked python benchmarks/bench_retrieval.py --fixture large \
  --iterations 60 --cold-iterations 9 > /tmp/memory-retrieval-large.json
uv run --locked python benchmarks/bench_retrieval.py --fixture large --dense-tags \
  --iterations 60 --cold-iterations 9 > /tmp/memory-retrieval-dense.json
```

Each run gets a fresh copy of the same fixture in a separate process. The order
is baseline, candidate, candidate, baseline. The harness compares all 17
**complete, ordered JSON responses**, not just IDs: scans, exact exclusions,
full-text ranking, tag aliases and counts, export, profiles, Sources, retag
preview and the calls that make up a `/brain` recall. Timing the handlers uses
SQLite `query_only` after initialization. `cache_empty` clears the Python Markdown,
vocabulary and identity caches, not the OS disk cache. Startup/stdio are timed separately
with the Python server directly, excluding launcher setup and LLM time. The
JSON contains each run's distributions and response hashes. CI checks the small
`--self-test` contract fixture and rejects `--in-place`; CI does not gate on timing.

## Integrated results vs. v0.3.2

4,800 synthetic memories, 53 projects (600 files in the scoped project), one
SQLite-only profile and one Source. Python 3.14.10, SQLite 3.54.1; values are the
median of the two run statistics for each version, in milliseconds.

| Operation | Warm p50 before → after | Warm p95 before → after | Cache-empty p50 before → after |
|---|---:|---:|---:|
| Exact project, no text query | 2.078 → 1.772 | 2.429 → 2.008 | 11.840 → 10.255 |
| Global scan, no text query | 19.531 → 14.079 | 27.572 → 18.536 | 100.059 → 81.758 |
| Global tag counts | 21.804 → 13.387 | 24.129 → 14.578 | 105.799 → 82.036 |
| Project export | 2.631 → 2.346 | 2.892 → 2.611 | 12.386 → 10.988 |
| Recall + external tag counts | 35.477 → 27.476 | 59.293 → 33.006 | 118.220 → 96.942 |

All 17 responses matched on **each** fixture (1,000 files, 4,800, and 4,800
with more distinct tag lists), and the source snapshots stayed unchanged. On
the 1,000-file fixture, global tags warm p95 went from 5.039 to 3.117 ms. With
high tag diversity, the gain was smaller (23.126 → 21.574 ms warm p95; cache-empty
p50 102.860 → 85.106 ms). FTS SQL/ranking stayed the same. Its timings moved in
both directions by fractions of a millisecond; the direct stdio startup median
was 417 → 439 ms on the regular large fixture and 415 → 409 ms on the dense one
(three launches per run). These are not estimates of time spent waiting for an
LLM or downloading dependencies on first launch.

## Why it is faster without stale results

- Exact-project queries enter only the requested project's type directories.
  Global traversal preserves path order and exact exclusions (a nested child
  does not disappear when its parent is excluded).
- Each cold Markdown parse splits the input once. For tag counts, identical
  serialized tag arrays are decoded once per query. No SQL-only tag count:
  Markdown edits must show up without running a reindex.
- Both caches use a single metadata read to check file identity and changes,
  including atomic replacements that keep the same length and mtime. The
  regression suite also checks hand edits and a reader next to a SQLite writer.
- No further optimization is adopted without a repeatable ≥10% p50/p95 gain or
  ≥50 ms on a relevant p95, identical valid results, and no repeatable
  regression on the other paths.

Historical measurements from October 2026 (3,864 files on a vault **copy**,
ID parity) are in [the original benchmark results](../memory-vault-server/benchmarks/results).
They used a different workload and measured an older per-project `/brain`
external loop; do not compare them directly with the synthetic results above.
