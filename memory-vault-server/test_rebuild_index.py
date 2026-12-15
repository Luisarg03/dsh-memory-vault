#!/usr/bin/env python3
"""Contract checks for rebuild identity, rollback and Source safety."""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

SERVER = Path(__file__).resolve().parent


def make_vault(tmp: Path, name: str) -> Path:
    vault = tmp / name
    vault.mkdir()
    for file in ("type-registry.yaml", "tag-vocabulary.json"):
        shutil.copyfile(SERVER.parent / "memory-vault" / file, vault / file)
    return vault


def snapshot(db):
    return tuple([tuple(r) for r in db.execute(sql)] for sql in (
        "SELECT * FROM entries ORDER BY id", "SELECT * FROM entry_files ORDER BY entry_id",
    ))


def write_fact(vault: Path, key: str, name: str, body: str) -> Path:
    file = vault / "projects" / key / "facts" / f"{name}.md"
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(
        "---\ntype: Fact\ndescription: manual\nproject: stale/metadata\n"
        "timestamp: 2026-01-01T00:00:00+00:00\ntags: [rebuild-test]\n---\n\n"
        + body, encoding="utf-8",
    )
    return file


def main() -> int:
    with tempfile.TemporaryDirectory() as t:
        tmp = Path(t)
        vault = make_vault(tmp, "migration")
        os.environ["MEMORY_PATH"] = str(vault)
        import rebuild_index as rebuild
        import server
        import store

        s = store.MemoryStore(vault)
        s.initialize()
        note = json.loads(server.handle_store_fact(s, {
            "project": "a/facts/child", "content": "Before legacy edit", "tags": ["python"],
        }))
        relpath = store.entry_file_relpath(s.db, note["id"])
        assert relpath is not None
        file = vault / relpath
        s.db.execute("DELETE FROM entry_files")  # Legacy UUID with no file map.
        s.db.commit()
        original = file.read_text(encoding="utf-8")
        file.write_text(original.replace("\n\nBefore legacy edit", "\n\nAfter keystone edit"), encoding="utf-8")
        profile = s.upsert_profile("a/facts/child", "DB only")
        src = s.store_source(url="https://example.test/s", title="S", description="D",
                             source_kind="link", content="  Source body\nline two  \n")
        preserve = [(r["id"], tuple(r)) for r in s.db.execute(
            "SELECT * FROM entries WHERE id IN (?, ?)", (profile["id"], src["id"]),
        )]
        # Replaying the old rebuild's duplicate must not cause either version
        # to win silently. This is the original failure reproduced on a copy.
        duplicate = rebuild._path_id(relpath)
        s._insert_row(duplicate, "fact", note["project"], "After keystone edit", "[]", 1.0,
                      None, s._make_dedup_key("fact", note["project"], "After keystone edit"),
                      note["created_at"], note["updated_at"])
        before = snapshot(s.db)
        n_ins, n_upd, errors = rebuild.rebuild(vault)
        assert (n_ins, n_upd) == (0, 0) and any("duplicate" in e for e in errors), errors
        assert snapshot(s.db) == before
        s.db.execute("DELETE FROM entries WHERE id = ?", (duplicate,))
        s.db.commit()

        # Exact basename and timestamp are proof for the legacy association.
        n_ins, n_upd, errors = rebuild.rebuild(vault)
        assert (n_ins, n_upd, errors) == (0, 2, []), (n_ins, n_upd, errors)
        assert s.search_entries(query="keystone")[0]["id"] == note["id"]
        assert not s.search_entries(query='"before legacy"')
        assert store.entry_file_relpath(s.db, note["id"]) == relpath
        assert [(r["id"], tuple(r)) for r in s.db.execute(
            "SELECT * FROM entries WHERE id IN (?, ?)", (profile["id"], src["id"]),
        )] == preserve
        before = snapshot(s.db)
        edited = file.read_bytes()
        assert rebuild.rebuild(vault) == (0, 2, []) and snapshot(s.db) == before
        assert file.read_bytes() == edited

        # A move between project scopes must not insert a second identity.
        moved = vault / "projects" / "b" / "facts" / file.name
        moved.parent.mkdir(parents=True)
        file.rename(moved)
        n_ins, n_upd, errors = rebuild.rebuild(vault)
        assert (n_ins, n_upd) == (0, 0) and any(
            note["id"] in error and "projects/b/facts/" in error for error in errors
        ), (n_ins, n_upd, errors)
        assert snapshot(s.db) == before
        moved.write_bytes(edited.replace(b"After keystone edit", b"Another edit after moving"))
        assert rebuild.rebuild(vault)[:2] == (0, 0)
        assert snapshot(s.db) == before
        moved.write_bytes(edited)
        moved.rename(file)

        # A rename with unchanged body is safe if the previous file is absent.
        renamed = file.with_name("renamed.md")
        file.rename(renamed)
        assert rebuild.rebuild(vault) == (0, 2, [])
        assert store.entry_file_relpath(s.db, note["id"]).endswith("/renamed.md")
        renamed.unlink()
        assert any(note["id"] in e for e in rebuild.rebuild(vault)[2]), "orphan not diagnosed"
        assert s.search_entries(query="keystone")[0]["id"] == note["id"]
        s.db.close()

        vault = make_vault(tmp, "conflict")
        s = store.MemoryStore(vault)
        s.initialize()
        note = s.upsert_entry("fact", "a", "Old writer body")
        relpath = store.entry_file_relpath(s.db, note["id"])
        (vault / relpath).unlink()
        s.db.execute("DELETE FROM entry_files")
        s.db.commit()
        bad = write_fact(vault, "a", "not-the-writer-name", "Unmatched edit")
        before = snapshot(s.db)
        errors = rebuild.rebuild(vault)[2]
        assert any(note["id"] in e for e in errors) and snapshot(s.db) == before, errors
        bad.unlink()
        s.db.close()

        # Fail COMMIT after the vocabulary write. Rows, map and exact original
        # vocabulary bytes must survive, not just the individual statement.
        vault = make_vault(tmp, "transaction")
        s = store.MemoryStore(vault)
        s.initialize()
        before = snapshot(s.db)
        vocab = (vault / store.VOCAB_FILENAME).read_bytes()
        lower = write_fact(vault, "a", "f", "lower")
        write_fact(vault, "A", "f", "upper")
        write_fact(vault, "a/facts/子", "f", "nested")
        duplicate = write_fact(vault, "a", "copy", "lower")
        assert "duplicate" in rebuild.rebuild(vault)[2][0] and snapshot(s.db) == before
        duplicate.unlink()
        init = store.MemoryStore.initialize

        def fail_commit(instance):
            init(instance)
            instance.db.set_authorizer(lambda op, arg, *_:
                sqlite3.SQLITE_DENY if op == sqlite3.SQLITE_TRANSACTION and arg == "COMMIT" else sqlite3.SQLITE_OK)

        with patch.object(store.MemoryStore, "initialize", fail_commit):
            assert rebuild.rebuild(vault)[:2] == (0, 0)
        assert snapshot(s.db) == before
        assert (vault / store.VOCAB_FILENAME).read_bytes() == vocab
        assert lower.is_file() and not (lower.parent.parent / "index.md").exists()

        # Two independent processes both converge under the writer lock.
        args = [sys.executable, "-B", str(SERVER / "rebuild_index.py"), "--memory-path", str(vault)]
        with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as a, \
                subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as b:
            for proc in (a, b):
                out, err = proc.communicate(timeout=20)
                assert proc.returncode == 0, (out, err)
        rows, entries = snapshot(s.db)
        assert {r[2] for r in rows} == {"a", "A", "a/facts/子"}, rows
        assert len(entries) == 3
        assert all((vault / "projects" / r[2] / "index.md").is_file() for r in rows)
        s.db.close()

    print("ok: rebuild identity, multi-process safety and rollback")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
