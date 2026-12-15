# Memory retrieval performance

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
SQLite `query_only` after initialization. `cache_empty` clears the Python Markdown
and vocabulary caches, not the OS disk cache. Startup/stdio are timed separately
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
