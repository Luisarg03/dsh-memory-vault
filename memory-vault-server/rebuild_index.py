"""Reconcile the derived SQLite index with OKF files, preserving row identity.

Stop writers and make a verified backup before running against an existing vault.
The rebuild never deletes rows or rewrites entry Markdown.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID

_store_mod = None  # Lazy import: the registry is selected once by MEMORY_PATH.


@dataclass(frozen=True)
class FileEntry:
    path: Path
    rel: str
    project: str
    kind: str
    parsed: dict
    dedup: str
    path_id: str

    @property
    def scope(self) -> tuple[str, str]:
        return self.project, self.kind


def _path_id(rel: str) -> str:
    # The old rebuild hashed str(Path), which uses the host's separator.
    return "rebuild-" + hashlib.sha1(str(Path(rel)).encode()).hexdigest()[:24]


def _collect(store, mod) -> list[FileEntry]:
    vault = store.storage_path
    projects = mod.contained_path(vault, "projects")
    raw = mod.contained_path(vault, "raw")
    for path in (projects, raw):
        if path.exists() and not path.is_dir():
            raise ValueError(f"not a directory: {path}")
    entries = []

    def add(path: Path, project: str, kind: str) -> None:
        rel = mod.file_relpath_for(vault, path)
        parsed = mod._parse_okf_file(path)
        if parsed is None:
            raise ValueError(f"unparseable entry: {rel}")
        is_source = kind == "source"
        url = parsed.get("source_url")
        if is_source and url is not None and not isinstance(url, str):
            raise ValueError(f"invalid Source URL: {rel}")
        if is_source:
            dedup = f"source:url:{url}" if url else _path_id(rel)
        else:
            dedup = store._make_dedup_key(kind, project, parsed["content"])
        entries.append(FileEntry(path, rel, project, kind, parsed, dedup,
                                 path.stem if is_source else _path_id(rel)))

    # Use the same exact project/tree semantics as retrieval (metadata cannot
    # move an entry). Profiles exist only in the DB.
    for project, filename in store._iter_project_files(None, None, []):
        path = Path(filename)
        kind = mod._DIR_TO_SINGULAR[path.parent.name]
        if path.parent.name in mod._type_order:
            add(path, mod.validate_project_key(project), kind)
    if raw.is_dir():
        for path in sorted(raw.glob("*.md")):
            if path.name != "index.md":
                mod._require_regular_file(path, "Source Markdown")
                add(path, "", "source")
    return entries


def _legacy_match(entry: FileEntry, row: sqlite3.Row, mod) -> bool:
    """An old MCP UUID has neither a path map nor a path-derived id."""
    stamp = row["created_at"]
    if not stamp or entry.parsed["created_at"] != stamp:
        return False
    try:
        if UUID(row["id"]).version != 4:
            return False
    except ValueError:
        return False
    # Recreate the original writer filename from the original (DB) body.
    # A file whose writer used a description instead is not provable from DB.
    title = row["content"].split("\n", 1)[0][:80].strip()
    if not title:
        return False
    stem = mod._slug(title)
    if entry.path.parent.name != "facts":
        stem = f"{stamp[:10]}-{stem}"
    return re.fullmatch(re.escape(stem) + r"(?:-[2-9]|-[1-9][0-9]+)?", entry.path.stem) is not None


def _file_body(content: str) -> str:
    return "\n".join(content.splitlines()).strip()


def _plan(store, mod, files: list[FileEntry]):
    db = store.db
    vault = store.storage_path
    rows = {r["id"]: r for r in db.execute("SELECT * FROM entries")}
    by_key = {r["dedup_key"]: r["id"] for r in rows.values()}
    mapped = dict(db.execute("SELECT entry_id, relpath FROM entry_files"))
    by_path = {path: entry_id for entry_id, path in mapped.items()}
    existing_paths = set()
    for entry_id, rel in mapped.items():
        parts = mod._validated_relpath_parts(rel)
        row = rows.get(entry_id)
        if row is None or row["entry_type"] == "profile":
            raise ValueError(f"invalid mapping: {entry_id} -> {rel}")
        if row["entry_type"] == "source":
            prefix = ("raw",)
        else:
            project = mod.validate_project_key(row["project"])
            prefix = ("projects", *project.split("/"), mod._TYPE_DIR_MAP[row["entry_type"]])
        if parts[:-1] != prefix or not parts[-1].endswith(".md"):
            raise ValueError(f"mapping outside entry scope: {entry_id} -> {rel}")
        path = mod.contained_path(vault, *parts)
        try:
            path.lstat()
        except FileNotFoundError:
            continue
        mod._require_regular_file(path, "mapped Markdown")
        existing_paths.add(rel)
    file_paths = {entry.rel for entry in files}
    skipped = existing_paths - file_paths
    if skipped:
        raise ValueError(f"mapped Markdown not scanned: {', '.join(sorted(skipped))}")

    planned: list[tuple[FileEntry, sqlite3.Row | None]] = []
    pending: set[str] = set()
    claimed: dict[str, str] = {}
    seen_keys: dict[str, str] = {}

    def claim(f: FileEntry, entry_id: str, row: sqlite3.Row | None) -> None:
        other = claimed.get(entry_id)
        if other is not None:
            raise ValueError(f"{f.rel} and {other} claim {entry_id}")
        if row is not None:
            if (row["project"], row["entry_type"]) != f.scope:
                raise ValueError(f"scope conflict: {f.rel} vs {entry_id}")
            old_rel = mapped.get(entry_id)
            if old_rel and old_rel != f.rel and (
                old_rel in existing_paths or row["dedup_key"] != f.dedup
            ):
                raise ValueError(f"ambiguous rename: {entry_id}: {old_rel} -> {f.rel}")
            if f.kind == "source":
                if row["dedup_key"] != f.dedup or _file_body(row["content"]) != f.parsed["content"]:
                    raise ValueError(f"immutable Source conflict: {entry_id} -> {f.rel}")
        claimed[entry_id] = f.rel
        planned.append((f, row))

    for f in files:
        other = seen_keys.get(f.dedup)
        if other is not None:
            raise ValueError(f"duplicate content or Source URL: {other} and {f.rel}")
        seen_keys[f.dedup] = f.rel
        # A second identity anywhere in these matches is an existing conflict,
        # not permission to overwrite the lower-priority row.
        matches = {i for i in (by_path.get(f.rel), f.path_id if f.path_id in rows else None,
                               by_key.get(f.dedup)) if i is not None}
        if len(matches) > 1:
            raise ValueError(f"conflicting identities for {f.rel}: {', '.join(sorted(matches))}")
        if matches:
            entry_id = matches.pop()
            claim(f, entry_id, rows[entry_id])
        else:
            pending.add(f.rel)

    # Evaluate legacy candidates only after matching all exact paths and bodies.
    # Unmatched rows in the same scope may be older versions of a candidate.
    unmatched = defaultdict(list)
    for entry_id, row in rows.items():
        if entry_id not in claimed and row["entry_type"] != "profile":
            unmatched[row["project"], row["entry_type"]].append(row)
    fresh = []
    for f in files:
        candidates = unmatched[f.scope]
        legacy = [r for r in candidates if r["id"] not in mapped and f.kind != "source"
                  and _legacy_match(f, r, mod)]
        if len(legacy) > 1:
            raise ValueError(f"ambiguous legacy file {f.rel}: " + ", ".join(r["id"] for r in legacy))
        if f.rel not in pending:
            if legacy:
                raise ValueError(f"pre-existing duplicate for {f.rel}: legacy {legacy[0]['id']} and indexed row")
            continue
        if legacy:
            claim(f, legacy[0]["id"], legacy[0])
        else:
            fresh.append(f)
    orphan_bodies = defaultdict(list)
    orphan_names = defaultdict(list)
    for group in unmatched.values():
        for row in group:
            entry_id = row["id"]
            if entry_id in claimed or row["entry_type"] == "source":
                continue
            stamp = row["created_at"]
            orphan_bodies[stamp, _file_body(row["content"])].append(entry_id)
            if entry_id in mapped:
                orphan_names[stamp, Path(mapped[entry_id]).name].append(entry_id)
    for f in fresh:
        ambiguous = [r["id"] for r in unmatched[f.scope] if r["id"] not in claimed]
        if ambiguous:
            raise ValueError(f"unmatched rows for {f.rel}: {', '.join(ambiguous)}")
        if f.kind != "source":
            stamp = f.parsed["created_at"]
            moved = set(orphan_bodies.get((stamp, f.parsed["content"]), ()))
            moved.update(orphan_names.get((stamp, f.path.name), ()))
            if moved:
                raise ValueError(f"possible move across project/type scopes: {f.rel} vs {', '.join(sorted(moved))}")
        claim(f, f.path_id, None)
    warnings = [f"orphan row left unchanged: {r['id']} ({mapped.get(r['id'], r['project'])})"
                for group in unmatched.values() for r in group if r["id"] not in claimed]
    return planned, warnings


def _apply(store, mod, planned, vocab) -> tuple[int, int, list[str]]:
    inserted, updated = 0, 0
    warnings = []
    for f, row in planned:
        e = f.parsed
        tags = mod._tags_list(e["tags"])
        try:
            tags, _ = mod.normalize_tags(tags, vocab, register=True)
        except mod.VocabularyError as exc:
            warnings.append(f"invalid tags kept in {f.rel}: {exc}")
        tags_json = json.dumps(tags, ensure_ascii=False)
        if row is None:
            store._insert_row(f.path_id, f.kind, f.project, e["content"], tags_json,
                              e["confidence"], e["openspec_change_id"], f.dedup,
                              e["created_at"], e["updated_at"], relpath=f.rel, commit=False)
            inserted += 1
        else:
            if f.kind == "source":
                # Never reconstruct Source content or identity from Markdown.
                if mod._tags_list(row["tags"]) != tags:
                    store.db.execute("UPDATE entries SET tags = ? WHERE id = ?", (tags_json, row["id"]))
            else:
                before = (row["content"], row["tags"], row["confidence"], row["openspec_change_id"], row["dedup_key"])
                after = (e["content"], tags_json, e["confidence"], e["openspec_change_id"], f.dedup)
                if before != after:
                    store.db.execute(
                        "UPDATE entries SET content=?, tags=?, confidence=?, openspec_change_id=?, dedup_key=?, updated_at=? WHERE id=?",
                        (*after, e["updated_at"], row["id"]),
                    )
            if mod.entry_file_relpath(store.db, row["id"]) != f.rel:
                mod.set_entry_file(store.db, row["id"], f.rel)
            updated += 1
    return inserted, updated, warnings


def rebuild(memory_path: Path) -> tuple[int, int, list[str]]:
    """Reconcile in one transaction. Counts include already-matched files."""
    mod = _store_mod or __import__("store")
    store = mod.MemoryStore(Path(memory_path))
    errors: list[str] = []
    try:
        with mod.vault_write_lock(store.storage_path):
            store.initialize()
            vault = store.storage_path
            vocab_path = vault / mod.VOCAB_FILENAME
            mod._require_regular_file(vocab_path, "tag vocabulary")
            original = vocab_path.read_bytes() if vocab_path.exists() else None
            vocab = mod.load_vocabulary(vault)
            original_canon = set(vocab["canonical"])
            vocab_written = False
            try:
                with store.db:
                    store.db.execute("BEGIN IMMEDIATE")
                    files = _collect(store, mod)
                    planned, warnings = _plan(store, mod, files)
                    projects = sorted({f.project for f in files if f.project})
                    indexes = [(p, mod._preflight_project_index(vault, p)) for p in projects]
                    inserted, updated, tag_warnings = _apply(store, mod, planned, vocab)
                    if set(vocab["canonical"]) != original_canon:
                        mod.save_vocabulary(vault, vocab)
                        vocab_written = True
            except BaseException:
                if vocab_written:
                    try:
                        if original is None:
                            vocab_path.unlink()
                        else:
                            mod.atomic_write_text(vocab_path, original.decode("utf-8"))
                    except OSError as exc:
                        errors.append(f"failed to restore tag vocabulary: {exc}")
                raise
            for project, index in indexes:
                try:
                    if not index.exists():
                        store._regenerate_project_index(project)
                except (OSError, ValueError) as exc:
                    errors.append(f"index committed; could not generate index.md for {project}: {exc}")
            return inserted, updated, [*warnings, *tag_warnings, *errors]
    except (OSError, RuntimeError, ValueError, sqlite3.Error, mod.VocabularyError) as exc:
        return 0, 0, [str(exc), *errors]
    finally:
        if store._db is not None:
            store.db.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--memory-path", type=Path, required=True, help="explicit absolute vault directory")
    target = parser.parse_args(argv).memory_path
    if not target.is_absolute() or target.is_symlink() or not target.is_dir():
        parser.error("--memory-path must be an existing absolute non-symlink directory")
    os.environ["MEMORY_PATH"] = str(target.resolve())
    inserted, updated, errors = rebuild(target)
    for error in errors:
        print(error, file=sys.stderr)
    print(f"Inserted: {inserted}, already-indexed: {updated}, diagnostics: {len(errors)}")
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
