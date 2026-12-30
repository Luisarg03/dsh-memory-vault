#!/usr/bin/env python3
"""ABBA retrieval benchmark. Only synthetic vaults in owned temporary directories.

Run with the server's dependencies: uv run --directory memory-vault-server
python benchmarks/bench_retrieval.py --fixture large > /tmp/retrieval.json
"""
from __future__ import annotations

import argparse
import asyncio
import functools
import hashlib
import json
import math
import os
import shutil
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve()
SERVER = HERE.parent.parent
REPO = SERVER.parent
BASELINE = "2d3a7e662bc924ddd9a0463352c2e193d757e3ac"  # v0.3.2
SOURCES = ("cli.py", "registry.py", "server.py", "store.py", "tags.py")
SIZES = {"mini": (24, 4, 12), "small": (1000, 20, 180), "large": (4800, 53, 600)}
PROJECT = "bench/scope"
OUTSIDE = {"exclude_projects": [PROJECT]}
ISOLATED_IMPORT = "import sys; sys.path.insert(0, sys.argv.pop(1)); "


def snapshot(path: Path, ref: str | None) -> None:
    path.mkdir()
    for name in ((*SOURCES, "routing.py") if ref is None else SOURCES):
        if ref is None:
            source = SERVER / name
            if source.is_symlink() or not source.is_file():
                raise ValueError(f"not a regular server source: {source}")
            data = source.read_bytes()
        else:
            data = subprocess.check_output(
                ["git", "--no-pager", "show", f"{ref}:memory-vault-server/{name}"], cwd=REPO,
            )
        (path / name).write_bytes(data)


def tree_hash(root: Path) -> str:
    h = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        if path.is_file():
            h.update(json.dumps([path.relative_to(root).as_posix(), path.stat().st_size]).encode())
            h.update(hashlib.sha256(path.read_bytes()).digest())
    return h.hexdigest()


def worker_env(vault: Path) -> dict[str, str]:
    env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "LANG", "LC_ALL") if k in os.environ}
    return {**env, "HOME": str(vault), "USERPROFILE": str(vault), "MEMORY_PATH": str(vault)}


def worker(func: str, code: Path, vault: Path, *args):
    # No public worker flags, inherited vault defaults, or sys.path from cwd.
    entry = ISOLATED_IMPORT + f"import runpy; runpy.run_path({str(HERE)!r})[{func!r}](*sys.argv[1:])"
    proc = subprocess.run(
        [sys.executable, "-I", "-B", "-c", entry, str(code), str(vault), *map(str, args)],
        cwd=vault, env=worker_env(vault), capture_output=True, text=True, timeout=180,
    )
    if proc.returncode:
        raise RuntimeError(f"{func} failed ({proc.returncode}):\n{proc.stderr}")
    if func == "measure":
        return json.loads(proc.stdout)


def seed(vault_path: str, size: str, dense: str) -> None:
    # Use the baseline's schema and FTS triggers instead of recreating them here.
    import store

    vault = Path(vault_path)
    count, nprojects, scoped = SIZES[size]
    projects = [PROJECT, "bench/scope/child", "nested/child", "nested.child"]
    projects += [f"other-{i:03d}" for i in range(nprojects - len(projects))]
    names = [f"topic-{i:03d}" for i in range(166)]
    vocab = {"canonical": {tag: {"aliases": [f"alias-{i:03d}"]} for i, tag in enumerate(names)}}
    (vault / "tag-vocabulary.json").write_text(json.dumps(vocab), encoding="utf-8")
    db = store.MemoryStore(vault)
    db.initialize()
    kinds = ("decision", "fact", "learning", "convention", "idea", "context")
    date = datetime(2026, 10, 1, tzinfo=timezone.utc)
    subjects = ("release SQLite index", "documentation", "source of truth", "CI release workflow")
    rows = []
    for i in range(count):
        project = PROJECT if i < scoped else projects[1 + (i - scoped) % (nprojects - 1)]
        kind = kinds[i % len(kinds)]
        body = f"Synthetic note {i}: {subjects[i % len(subjects)]}.\n\n" + (
            "Repeated test detail about memory retrieval, validation and the vault. " * (3 + i % 7)
        ).strip()
        # Repeated lists by default; dense lists use different pairs from the same vocabulary.
        tags = [names[i % 83], names[83 + i // 83]] if dense == "True" else [names[i % 16], names[16 + i % 8]]
        stamp = (date + timedelta(seconds=i // 2)).isoformat()
        file = vault / "projects" / project / store._TYPE_DIR_MAP[kind] / f"entry-{i:05d}.md"
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(
            f"---\ntype: {kind.title()}\ndescription: Synthetic note {i}\n"
            f"project: {project}\ntimestamp: {stamp}\ntags: {json.dumps(tags)}\n---\n\n{body}\n",
            encoding="utf-8",
        )
        rows.append((f"entry-{i:05d}", kind, project, body, json.dumps(tags), 1.0, None,
                     db._make_dedup_key(kind, project, body), stamp, stamp))
    # Malformed OKF is ignored by both versions; DB-only profiles do not need a file.
    (vault / "projects" / PROJECT / "facts" / "malformed.md").write_text("Not OKF\n", encoding="utf-8")
    stamp = date.isoformat()
    rows.append(("profile", "profile", PROJECT, "Synthetic SQLite project profile.", '["topic-000"]',
                 1.0, None, f"profile:{PROJECT}", stamp, stamp))
    raw = vault / "raw"
    raw.mkdir()
    source_url = "https://bench.invalid/reference"
    source = "Synthetic SQLite reference."
    (raw / "reference.md").write_text(
        f"---\ntype: Source\nsource_url: {source_url}\nsource_kind: link\ntimestamp: {stamp}\n"
        f'tags: ["topic-000"]\n---\n\n{source}\n', encoding="utf-8",
    )
    rows.append(("reference", "source", "", source, '["topic-000"]', 1.0, None,
                 f"source:url:{source_url}", stamp, stamp))
    with db.db:
        db.db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", rows)
    db.db.close()


def operations(api, db):
    def bind(handler, **params):
        return functools.partial(handler, db, params)

    search = functools.partial(bind, api.handle_search_memory)
    tags = functools.partial(bind, api.handle_list_tags)
    recall = [search(project=PROJECT, max_results=20), search(max_results=20, **OUTSIDE), tags(**OUTSIDE)]
    return {
        "fts_any": search(query="SQLite release"),
        "fts_all": search(query="CI release", match="all"),
        "fts_phrase": search(query='"source of truth"'),
        "fts_project": search(project=PROJECT, query="release"),
        "fts_external": search(query="release", **OUTSIDE),
        "project_scan": search(project=PROJECT, max_results=200),
        "project_tags": search(project=PROJECT, tags=["alias-000", "topic-001"]),
        "global_scan": search(max_results=200),
        "source": search(entry_type="source"),
        "fts_profile": search(entry_type="profile", query="profile"),
        "tags_project": tags(project=PROJECT),
        "tags_global": tags(limit=50),
        "tags_alias_limit": tags(query="alias-00", limit=5),
        "export": bind(api.handle_export_memories, project=PROJECT),
        "profile": bind(api.handle_get_profile, project=PROJECT),
        "retag_preview": bind(api.handle_update_memory_tags, project=PROJECT,
                              entry_type="decision", id="entry-00000", tags=["topic-000"]),
        # Representative public calls, not time spent in a skill or LLM.
        "brain_recall": lambda: json.dumps([call() for call in recall]),
    }


def summary(values: list[float]) -> dict[str, float]:
    return {"p50": statistics.median(values), "p95": sorted(values)[math.ceil(.95 * len(values)) - 1]}


def elapsed(started: float) -> float:
    return (time.perf_counter() - started) * 1000


def measure(vault: str, warm: str, cold: str) -> None:
    import server
    import store

    db = store.MemoryStore(Path(vault))
    start = time.perf_counter()
    db.initialize()  # Own temp copy only; permits both versions to create their own schema.
    initialization = elapsed(start)
    db.db.execute("PRAGMA query_only=ON")
    if db.db.execute("PRAGMA query_only").fetchone()[0] != 1:
        raise RuntimeError("timed probe requires a read-only SQLite connection")
    responses, result = {}, {}
    context_stats = None
    try:
        for name, call in operations(server, db).items():
            expected = call()
            json.loads(expected)
            responses[name] = expected
            result[name] = {}
            for phase, n in (("warm", int(warm)), ("cache_empty", int(cold))):
                samples = []
                for _ in range(n):
                    if phase == "cache_empty":
                        store._parse_okf_file_cached.cache_clear()
                        db._vocab_cache = None
                        getattr(db, "_identity_cache", {}).clear()
                    started = time.perf_counter()
                    actual = call()
                    samples.append(elapsed(started))
                    if actual != expected:
                        raise RuntimeError(f"non-repeatable response: {name} ({phase})")
                result[name][phase] = summary(samples)
        if hasattr(server, "context_packet"):
            def recall_context():
                return json.dumps(server.context_packet(db, {"project": PROJECT}), ensure_ascii=False)

            expected_context = recall_context()
            if len(expected_context) > 12_000:
                raise RuntimeError("context exceeds the public response budget")
            context_stats = {"mcp_calls": 1, "response_characters": len(expected_context)}
            for phase, samples_count in (("warm", int(warm)), ("cache_empty", int(cold))):
                samples = []
                for sample in range(samples_count):
                    if phase == "cache_empty":
                        store._parse_okf_file_cached.cache_clear()
                        db._vocab_cache = None
                        getattr(db, "_identity_cache", {}).clear()
                    started = time.perf_counter()
                    actual = recall_context()
                    samples.append(elapsed(started))
                    if actual != expected_context:
                        raise RuntimeError("non-repeatable get_context response")
                context_stats[phase] = summary(samples)
    finally:
        db.db.close()
    print(json.dumps({"response": responses, "timings_ms": result, "initialize_ms": initialization, "get_context": context_stats}))


async def stdio(code: Path, vault: Path, samples: int) -> dict:
    from mcp import ClientSession, StdioServerParameters, stdio_client

    entry = ISOLATED_IMPORT + "import server; server.main()"
    params = StdioServerParameters(
        command=sys.executable, args=["-I", "-B", "-c", entry, str(code)],
        cwd=str(vault), env=worker_env(vault),
    )
    starts, reads = [], []
    for _ in range(samples):
        started = time.perf_counter()
        async with stdio_client(params) as (receive, send):
            async with ClientSession(receive, send, read_timeout_seconds=15) as session:
                await session.initialize()
                starts.append(elapsed(started))
                started = time.perf_counter()
                result = await session.call_tool("search_memory", {"project": PROJECT, "query": "release"})
                reads.append(elapsed(started))
                if result.is_error or not json.loads(result.content[0].text):
                    raise RuntimeError("stdio fixture did not return the scoped FTS result")
    return {"start_to_initialize_ms": summary(starts), "scoped_fts_round_trip_ms": summary(reads)}


def compare(expected: dict, actual: dict) -> None:
    differences = sorted(k for k in expected.keys() | actual.keys() if expected.get(k) != actual.get(k))
    if differences:
        raise RuntimeError(f"complete ordered JSON parity failed: {', '.join(differences)}")


def run(args):
    baseline_ref = getattr(args, "baseline_ref", BASELINE)
    size = "mini" if args.self_test else args.fixture
    warm, cold, launches = (1, 1, 1) if args.self_test else (args.iterations, args.cold_iterations, 3)
    with tempfile.TemporaryDirectory(prefix="memory-retrieval-") as tmp:
        root = Path(tmp)
        fixture = root / "fixture"
        fixture.mkdir()
        registry = REPO / "memory-vault/type-registry.yaml"
        if registry.is_symlink() or not registry.is_file():
            raise ValueError("starter registry must be a regular file")
        shutil.copyfile(registry, fixture / registry.name)
        base, candidate = root / "baseline", root / "candidate"
        snapshot(candidate, None)
        if not args.self_test:
            snapshot(base, baseline_ref)
        worker("seed", candidate if args.self_test else base, fixture, size, args.dense_tags)
        frozen = {path: tree_hash(path) for path in ([fixture, candidate] if args.self_test else [fixture, base, candidate])}
        runs, expected = [], None
        # Self-test also covers child isolation, stdio and parity between copies.
        schedule = [candidate, candidate] if args.self_test else [base, candidate, candidate, base]
        for i, code in enumerate(schedule):
            vault = root / f"run-{i}"
            shutil.copytree(fixture, vault)
            result = worker("measure", code, vault, warm, cold)
            response = result.pop("response")
            if expected is None:
                expected = response
            else:
                compare(expected, response)
            result["version"] = code.name
            result["stdio"] = asyncio.run(stdio(code, vault, launches))
            runs.append(result)
        if any(tree_hash(path) != original for path, original in frozen.items()):
            raise RuntimeError("benchmark modified a frozen input")
        print(json.dumps({
            "baseline": baseline_ref if not args.self_test else None,
            "fixture": {"files": SIZES[size][0], "projects": SIZES[size][1],
                        "scoped_files": SIZES[size][2], "dense_tags": args.dense_tags},
            "runtime": {"python": sys.version.split()[0], "sqlite": sqlite3.sqlite_version},
            "samples_per_run": {"warm": warm, "cache_empty": cold, "startup": launches},
            "parity": {"identical": True, "operations": len(expected), "sha256": {
                name: hashlib.sha256(raw.encode()).hexdigest() for name, raw in expected.items()}},
            "snapshots_unchanged": True,
            "candidate_source_sha256": frozen[candidate],
            "runs": runs,
        }, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--fixture", choices=("small", "large"), default="small")
    parser.add_argument("--dense-tags", action="store_true")
    parser.add_argument("--iterations", type=int, default=30)
    parser.add_argument("--cold-iterations", type=int, default=7)
    parser.add_argument("--self-test", action="store_true", help="mini synthetic fixture for CI")
    parser.add_argument("--baseline-ref", default=BASELINE, help="Git revision to compare (default: v0.3.2)")
    args = parser.parse_args()
    if not args.baseline_ref or args.baseline_ref.startswith("-"):
        parser.error("baseline-ref must be a Git revision, not an option")
    if not 1 <= args.iterations <= 200 or not 1 <= args.cold_iterations <= 30:
        parser.error("sample counts must be 1–200 warm and 1–30 cache-empty")
    run(args)


if __name__ == "__main__":
    main()
