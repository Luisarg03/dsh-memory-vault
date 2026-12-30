"""Manifest-driven, copy-only migration. Dry runs never initialize a vault."""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import time
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

from routing import canonical_directory
from store import MemoryStore, _ensure_contained_dirs, _tags_list, contained_path, entry_file_relpath, set_entry_file, validate_project_key
from tags import TAG_RE, _canonical_map, atomic_write_text, load_vocabulary, vault_write_lock


@contextmanager
def readonly_store(path):
    root = Path(canonical_directory(str(path)))
    store = MemoryStore(root)
    store._check_storage_files()
    store._load_registry()
    if not (root / "memory.db").is_file():
        yield store
        return
    store._db = sqlite3.connect((root / "memory.db").as_uri() + "?mode=ro", uri=True)
    store._db.row_factory = sqlite3.Row
    store.db.execute("PRAGMA query_only=ON")
    try:
        if store.db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise ValueError("vault integrity check failed")
        yield store
    finally:
        store.db.close()


def inventory(path):
    with readonly_store(path) as store:
        rows = [dict(row) for row in store.db.execute("SELECT * FROM entries ORDER BY project, entry_type, id")] if store._db else []
        return {"vault": str(store.storage_path), "counts": dict(Counter(row["entry_type"] for row in rows)),
                "entries": [{"id": row["id"], "project": row["project"], "entry_type": row["entry_type"],
                             "content_sha256": hashlib.sha256(row["content"].encode()).hexdigest()} for row in rows]}


def _string_list(manifest, key):
    result = manifest.get(key, [])
    if not isinstance(result, list) or not all(isinstance(item, str) and item for item in result) or len(set(result)) != len(result):
        raise ValueError(f"{key} must be a list of unique non-empty strings")
    return result


def prepare(manifest):
    if not isinstance(manifest, dict) or type(manifest.get("version")) is not int or manifest["version"] != 1:
        raise ValueError("unsupported migration manifest version")
    source = Path(canonical_directory(manifest.get("source")))
    destination = Path(canonical_directory(manifest.get("destination")))
    if source.is_relative_to(destination) or destination.is_relative_to(source):
        raise ValueError("source and destination must not overlap")
    projects = _string_list(manifest, "projects")
    for project in projects:
        validate_project_key(project)
    entry_ids = _string_list(manifest, "entry_ids")
    excluded = _string_list(manifest, "exclude_entry_ids")
    source_ids = _string_list(manifest, "source_ids")
    extra_files = _string_list(manifest, "files")
    approved_tags = _string_list(manifest, "tag_metadata")
    with readonly_store(source) as origin, readonly_store(destination) as target:
        if origin._db is None:
            raise ValueError("source has no database; rebuild a verified copy first")
        rows = [dict(row) for row in origin.db.execute("SELECT * FROM entries ORDER BY id")]
        all_ids = {row["id"] for row in rows}
        if not set(projects).issubset({row["project"] for row in rows if row["entry_type"] != "source"}):
            raise ValueError("manifest names an unknown project")
        if not set(entry_ids + excluded + source_ids).issubset(all_ids):
            raise ValueError("manifest names an unknown entry ID")
        if any(row["entry_type"] != "source" for row in rows if row["id"] in source_ids):
            raise ValueError("source_ids must identify Source entries")
        if any(row["entry_type"] == "source" for row in rows if row["id"] in entry_ids):
            raise ValueError("Sources must be assigned explicitly through source_ids")
        selected = [row for row in rows if row["id"] not in excluded and
                    ((row["entry_type"] != "source" and row["project"] in projects) or row["id"] in entry_ids + source_ids)]
        existing = {row["id"]: dict(row) for row in target.db.execute("SELECT * FROM entries")} if target._db else {}
        dedup = {row["dedup_key"]: row["id"] for row in existing.values()}
        mappings = dict(target.db.execute("SELECT entry_id, relpath FROM entry_files")) if target._db else {}
        owners = {relpath: entry_id for entry_id, relpath in mappings.items()}
        files = {}
        selected_mappings = {}
        for row in selected:
            kind = row["entry_type"]
            if kind not in target.valid_types or origin.type_dirs.get(kind) != target.type_dirs.get(kind) or origin.type_labels.get(origin.type_dirs.get(kind)) != target.type_labels.get(target.type_dirs.get(kind)):
                raise ValueError(f"incompatible registry for selected type: {kind}")
            if row["id"] in existing and row != existing[row["id"]]:
                raise ValueError(f"entry identity conflict: {row['id']}")
            if row["dedup_key"] in dedup and dedup[row["dedup_key"]] != row["id"]:
                raise ValueError("deduplication identity conflict; entries will not be merged")
            if kind in origin.valid_types:
                relpath = entry_file_relpath(origin.db, row["id"])
                if not relpath:
                    raise ValueError("missing entry-file mapping; rebuild a verified source copy first")
                source_file = contained_path(source, *relpath.split("/"))
                expected = ("raw",) if kind == "source" else ("projects", *validate_project_key(row["project"]).split("/"), origin.type_dirs[kind])
                if tuple(relpath.split("/")[:-1]) != expected:
                    raise ValueError("entry mapping escapes its declared project/type")
                parsed = origin._parse_okf_file(source_file)
                if not parsed or parsed["entry_type"] != kind or parsed["content"] != "\n".join(row["content"].splitlines()).strip():
                    raise ValueError("source Markdown and database diverge; reconcile a copy first")
                if relpath in owners and owners[relpath] != row["id"]:
                    raise ValueError("destination path belongs to a different entry")
                if row["id"] in mappings and mappings[row["id"]] != relpath:
                    raise ValueError("destination entry mapping differs")
                files[relpath] = source_file.read_bytes()
                selected_mappings[row["id"]] = relpath
        for relpath in extra_files:
            parts = relpath.split("/")
            if len(parts) < 2 or parts[0] != "raw" or relpath.endswith(".md"):
                raise ValueError("extra files must be explicit non-Markdown originals under raw/")
            files[relpath] = contained_path(source, *parts).read_bytes()
        for relpath, content in files.items():
            target_file = contained_path(destination, *relpath.split("/"))
            if target_file.exists() and (not target_file.is_file() or target_file.read_bytes() != content):
                raise ValueError(f"destination file conflict: {relpath}")
            if relpath.endswith(".md"):
                for reference in re.findall(r"(?:\]\(|^resource:\s*)(raw/[^\s)<>]+)", content.decode("utf-8"), flags=re.MULTILINE):
                    linked = contained_path(destination, *reference.split("/"))
                    if reference not in files and not linked.is_file():
                        raise ValueError(f"unassigned raw reference: {reference}; include its original explicitly")
        vocabulary = load_vocabulary(destination)
        source_vocabulary = load_vocabulary(source)
        selected_tags = {tag for row in selected for tag in _tags_list(row["tags"]) if isinstance(tag, str) and TAG_RE.fullmatch(tag)}
        if not set(approved_tags).issubset(selected_tags & source_vocabulary["canonical"].keys()):
            raise ValueError("tag_metadata must name selected canonical tags")
        for tag in sorted(selected_tags):
            definition = source_vocabulary["canonical"][tag] if tag in approved_tags else {"aliases": []}
            if tag in approved_tags and tag in vocabulary["canonical"] and vocabulary["canonical"][tag] != definition:
                raise ValueError(f"tag catalog conflict: {tag}")
            vocabulary["canonical"].setdefault(tag, definition)
        if _canonical_map(vocabulary)["ambiguous"]:
            raise ValueError("ambiguous aliases in destination vocabulary")
        return {"source": str(source), "destination": str(destination), "rows": selected,
                "mappings": selected_mappings, "files": files, "vocabulary": vocabulary}


def migrate(manifest, *, apply=False, ack_writers_stopped=False, backup_root=None):
    if apply and (not ack_writers_stopped or not backup_root):
        raise ValueError("apply requires --ack-writers-stopped and --backup-root")
    plan = prepare(manifest)
    report = {"source": plan["source"], "destination": plan["destination"], "dry_run": not apply,
              "entry_ids": [row["id"] for row in plan["rows"]],
              "counts": dict(Counter(row["entry_type"] for row in plan["rows"])),
              "files": {relpath: hashlib.sha256(content).hexdigest() for relpath, content in plan["files"].items()}}
    if not apply:
        return report
    from vault_ops import cmd_backup

    backup = Path(backup_root)
    if not backup.is_absolute():
        raise ValueError("backup root must be absolute")
    for root in (Path(plan["source"]), Path(plan["destination"])):
        if backup.resolve().is_relative_to(root) or root.is_relative_to(backup.resolve()):
            raise ValueError("backup root must be outside both vaults")
    backup = backup / str(time.time_ns())
    backup.mkdir(parents=True, mode=0o700)
    cmd_backup(SimpleNamespace(vault=plan["source"], dest=str(backup / "source"), ack_writers_stopped=True))
    target = MemoryStore(Path(plan["destination"]))
    target.initialize()
    created = []
    vocabulary_path = target.storage_path / "tag-vocabulary.json"
    original_vocabulary = vocabulary_path.read_bytes() if vocabulary_path.exists() else None
    try:
        cmd_backup(SimpleNamespace(vault=plan["destination"], dest=str(backup / "destination"), ack_writers_stopped=True))
        with vault_write_lock(target.storage_path):
            fresh = prepare(manifest)
            if fresh != plan:
                raise ValueError("vault changed after preflight; repeat the dry run")
            try:
                with target.db:
                    for relpath, content in plan["files"].items():
                        parts = relpath.split("/")
                        _ensure_contained_dirs(target.storage_path, *parts[:-1])
                        path = contained_path(target.storage_path, *parts)
                        if not path.exists():
                            with path.open("xb") as output:
                                created.append(path)
                                path.chmod(0o600)
                                output.write(content)
                    for row in plan["rows"]:
                        found = target.db.execute("SELECT 1 FROM entries WHERE id = ?", (row["id"],)).fetchone()
                        if found:
                            if row["id"] in plan["mappings"]:
                                set_entry_file(target.db, row["id"], plan["mappings"][row["id"]])
                            continue
                        target._insert_row(row["id"], row["entry_type"], row["project"], row["content"], row["tags"],
                            row["confidence"], row["openspec_change_id"], row["dedup_key"], row["created_at"], row["updated_at"],
                            relpath=plan["mappings"].get(row["id"]), commit=False)
                    atomic_write_text(vocabulary_path, json.dumps(plan["vocabulary"], ensure_ascii=False, indent=2) + "\n")
                    for row in plan["rows"]:
                        copied = dict(target.db.execute("SELECT * FROM entries WHERE id = ?", (row["id"],)).fetchone())
                        if copied != row:
                            raise ValueError("row verification failed")
                    for relpath, content in plan["files"].items():
                        if contained_path(target.storage_path, *relpath.split("/")).read_bytes() != content:
                            raise ValueError("file verification failed")
                    if target.db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                        raise ValueError("destination integrity check failed")
            except BaseException:
                for path in reversed(created):
                    path.unlink(missing_ok=True)
                if original_vocabulary is None:
                    vocabulary_path.unlink(missing_ok=True)
                else:
                    atomic_write_text(vocabulary_path, original_vocabulary.decode("utf-8"))
                raise
    finally:
        target.db.close()
    report.update({"verified": True, "backup": str(backup)})
    return report
