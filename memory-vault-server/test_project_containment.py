#!/usr/bin/env python3
"""Contract checks: project-key containment for writes and reads.

Run: PYTHONDONTWRITEBYTECODE=1 ./.venv/bin/python test_project_containment.py
"""

from __future__ import annotations

import importlib
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parent
REPO_VAULT = SERVER_DIR.parent / "memory-vault"
sys.path.insert(0, str(SERVER_DIR))


def make_vault(tmp: str) -> Path:
    vault = Path(tmp) / "vault"
    (vault / "projects").mkdir(parents=True)
    (vault / "raw").mkdir()
    shutil.copy(REPO_VAULT / "type-registry.yaml", vault / "type-registry.yaml")
    shutil.copy(REPO_VAULT / "tag-vocabulary.json", vault / "tag-vocabulary.json")
    os.environ["MEMORY_PATH"] = str(vault)
    for mod in ("store", "server", "rebuild_index", "vault_ops"):
        sys.modules.pop(mod, None)
    return vault


def check_bad_keys(store, server, vault: Path) -> None:
    bad_keys = [
        "", " ", "../outside", "a/../outside", "/abs/path", "C:/drive",
        "a\\b", "a//b", "a/", " leading", "trailing ", ".", "..",
        "a/\x00b", "a\nb", "a\rb",
    ]
    s = store.MemoryStore(vault)
    s.initialize()
    db_before = s.db.execute("SELECT COUNT(*) FROM entries").fetchone()[0]
    for key in bad_keys:
        for fn in (
            lambda k=key: store.validate_project_key(k),
            lambda k=key: s.upsert_entry("decision", k, "content"),
            lambda k=key: s.upsert_profile(k, "content"),
            lambda k=key: s.update_memory_tags(k, "fact", "missing", ["t"]),
            lambda k=key: server._handle_store_typed(s, {"project": k, "content": "x"}, "fact"),
            lambda k=key: server.handle_store_profile(s, {"project": k, "content": "x"}),
            lambda k=key: server.handle_update_memory_tags(
                s, {"project": k, "entry_type": "fact", "id": "missing"},
            ),
        ):
            try:
                fn()
            except Exception:
                continue
            raise AssertionError(f"bad project key accepted: {key!r}")
    db_after = s.db.execute("SELECT COUNT(*) FROM entries").fetchone()[0]
    assert db_before == db_after, (db_before, db_after)
    assert not list((vault.parent).rglob("*.md")), "write escaped or partial file left"


def check_valid_keys(store, vault: Path) -> None:
    s = store.MemoryStore(vault)
    s.initialize()
    valid = ["proj", "org/repo", "@scope/pkg", "中文/项目", "with space", "a.b", "a-b_c"]
    for key in valid:
        assert store.validate_project_key(key) == key
        r = s.upsert_entry("fact", key, f"content for {key}", description="d")
        assert r["created"] and r["project"] == key
        path = vault / "projects" / key / "facts"
        assert path.is_dir() and any(path.glob("*.md")), (key, path)
        rel = s.db.execute(
            "SELECT relpath FROM entry_files WHERE entry_id = ?", (r["id"],)
        ).fetchone()[0]
        assert rel.startswith("projects/") and rel.endswith(".md"), rel
        assert not Path(rel).is_absolute()


def check_reads(isolate, store, vault: Path) -> None:
    isolate()
    s = store.MemoryStore(vault)
    s.initialize()
    s.upsert_entry("fact", "readproj", "visible", description="d")
    for key in ["../outside", "/abs", "a/../b", "a//b", "a\\b"]:
        for fn in (
            lambda k=key: s.search_entries(project=k),
            lambda k=key: s.list_tags(project=k),
            lambda k=key: s.export_entries(project=k),
        ):
            try:
                fn()
            except ValueError:
                pass
            else:
                raise AssertionError(f"invalid project accepted: {key!r}")
        assert all(r["project"] != key for r in s.search_entries())
    assert s.search_entries(project="readproj"), "readproj lost"
    import server as srv

    for bad in ("", False, 0, [], "   ", "../outside"):
        for handler in (srv.handle_search_memory, srv.handle_list_tags):
            try:
                handler(s, {"project": bad, "query": "sqlite"})
            except Exception:
                pass
            else:
                raise AssertionError(f"{handler.__name__} widened bad project {bad!r}")
    try:
        srv.handle_export_memories(s, {"project": "../outside"})
    except Exception:
        pass
    else:
        raise AssertionError("export accepted invalid project")


def check_root_and_dir_types(isolate, store, server, vault: Path) -> None:
    outside = vault.parent / "outside2"
    outside.mkdir()
    isolate()
    s = store.MemoryStore(vault)
    s.initialize()

    # projects root is a symlink: no write must land in the outside directory.
    projects = vault / "projects"
    saved = vault / "projects_saved"
    projects.rename(saved)
    projects.symlink_to(outside, target_is_directory=True)
    for fn in (
        lambda: s.upsert_entry("fact", "proj", "root-link"),
        lambda: server.handle_store_decision(
            s, {"project": "proj", "content": "root-link-handler"}
        ),
    ):
        try:
            fn()
        except Exception:
            pass
        else:
            raise AssertionError("symlinked projects root accepted")
    assert not list(outside.rglob("*")), "write escaped through projects root"
    projects.unlink()
    saved.rename(projects)

    # projects is a regular file: lstat/type checks must reject it.
    shutil.rmtree(vault / "projects")
    (vault / "projects").write_text("not a dir", encoding="utf-8")
    try:
        s.upsert_entry("fact", "proj", "file-root")
    except Exception:
        pass
    else:
        raise AssertionError("regular file projects root accepted")
    assert (vault / "projects").read_text(encoding="utf-8") == "not a dir"
    (vault / "projects").unlink()
    (vault / "projects").mkdir()

    # A file where a type directory belongs must not be replaced by a dir.
    (vault / "projects" / "typedir").mkdir()
    (vault / "projects" / "typedir" / "facts").write_text("file", encoding="utf-8")
    try:
        s.upsert_entry("fact", "typedir", "blocked")
    except Exception:
        pass
    else:
        raise AssertionError("regular file type directory accepted")
    assert (vault / "projects" / "typedir" / "facts").read_text(
        encoding="utf-8"
    ) == "file"

    # An unwritable projects root must fail rather than widen the target.
    shutil.rmtree(vault / "projects")
    (vault / "projects").mkdir()
    (vault / "projects").chmod(0o555)
    try:
        try:
            s.upsert_entry("fact", "readonly", "blocked")
        except (PermissionError, OSError):
            pass
        else:
            raise AssertionError("unwritable projects root accepted")
    finally:
        (vault / "projects").chmod(0o755)


def check_stale_mapping(isolate, store, vault: Path) -> None:
    isolate()
    s = store.MemoryStore(vault)
    s.initialize()
    a = s.upsert_entry("fact", "mapped-a", "same body", description="a")
    s.upsert_entry("fact", "mapped-b", "same body", description="b")
    other = s.db.execute(
        "SELECT relpath FROM entry_files WHERE entry_id != ?",
        (a["id"],),
    ).fetchone()
    assert other is not None
    s.db.execute(
        "UPDATE entry_files SET relpath = ? WHERE entry_id = ?",
        ("projects/" + other[0].split("/", 1)[1] + ".alias",
         a["id"]),
    )
    s.db.commit()
    try:
        s.update_memory_tags(project="mapped-a", entry_type="fact",
                             entry_id=a["id"], tags=["x"])
    except RuntimeError:
        pass
    else:
        raise AssertionError("cross-project mapped path accepted")


def check_index_and_source_links(isolate, store, vault: Path) -> None:
    outside = vault.parent / "outside3"
    outside.mkdir()
    isolate()
    s = store.MemoryStore(vault)
    s.initialize()
    (vault / "projects" / "in").mkdir()
    (vault / "projects" / "in" / "facts").mkdir()
    (outside / "index.md").write_text("outside index", encoding="utf-8")
    (vault / "projects" / "in" / "index.md").symlink_to(outside / "index.md")
    try:
        s._regenerate_project_index("in")
    except Exception:
        pass
    else:
        raise AssertionError("symlinked index accepted")
    vocab = vault / "tag-vocabulary.json"
    before = vocab.read_bytes()
    rows_before = s.db.execute("SELECT COUNT(*) FROM entries").fetchone()[0]
    try:
        s.upsert_entry("fact", "in", "must not be persisted", tags=["new-unregistered-tag"])
    except ValueError:
        pass
    else:
        raise AssertionError("wrote an entry despite unsafe index path")
    assert not list((vault / "projects" / "in" / "facts").iterdir())
    assert s.db.execute("SELECT COUNT(*) FROM entries").fetchone()[0] == rows_before
    assert vocab.read_bytes() == before
    assert (outside / "index.md").read_text(encoding="utf-8") == "outside index"
    (vault / "projects" / "in" / "index.md").unlink()

    (outside / "raw").mkdir()
    (vault / "raw").rmdir()
    (vault / "raw").symlink_to(outside / "raw", target_is_directory=True)
    try:
        s.store_source(url="https://x.test/link", title="T", description="D",
                       source_kind="link", content="x")
    except Exception:
        pass
    else:
        raise AssertionError("symlinked raw root accepted")
    assert not list((outside / "raw").rglob("*")), "write escaped through raw root"
    (vault / "raw").unlink()
    (vault / "raw").mkdir()


def check_storage_leaves(store, tmp: Path) -> None:
    witness = tmp / "storage-witness"
    witness.write_bytes(b"untouched")
    for i, leaf in enumerate(("memory.db", "memory.db-wal", "memory.db-shm", "memory.db-journal", "tag-vocabulary.json")):
        isolated = tmp / f"storage-{i}"
        isolated.mkdir()
        (isolated / leaf).symlink_to(witness)
        try:
            store.MemoryStore(isolated).initialize()
        except ValueError as exc:
            assert leaf in str(exc), exc
        else:
            raise AssertionError(f"accepted linked {leaf}")
        assert witness.read_bytes() == b"untouched" and (isolated / leaf).is_symlink()


def check_symlinks(isolate, store, vault: Path) -> None:
    outside = vault.parent / "outside"
    outside.mkdir()
    isolate()
    s = store.MemoryStore(vault)
    s.initialize()
    (vault / "projects" / "evil").symlink_to(outside)
    try:
        s.upsert_entry("fact", "evil", "escape")
        raise AssertionError("symlinked project dir accepted")
    except ValueError:
        pass
    assert not list(outside.rglob("*")), "write escaped via symlink"
    assert s.search_entries(project="evil") == []
    assert all(e["project"] != "evil" for e in s.search_entries())

    (vault / "projects" / "ok").mkdir()
    (vault / "projects" / "ok" / "facts").symlink_to(outside)
    try:
        s.upsert_entry("fact", "ok", "escape2")
        raise AssertionError("symlinked type dir accepted")
    except ValueError:
        pass
    assert not list(outside.rglob("*"))

    (vault / "projects" / "ok" / "facts").unlink()
    (vault / "projects" / "ok" / "facts").mkdir()
    (outside / "hello.md").write_text("outside", encoding="utf-8")
    (vault / "projects" / "ok" / "facts" / "hello.md").symlink_to(outside / "hello.md")
    try:
        s.upsert_entry("fact", "ok", "hello")
        raise AssertionError("symlinked leaf accepted")
    except ValueError:
        pass
    assert (outside / "hello.md").read_text(encoding="utf-8") == "outside"


def check_cache_freshness(isolate, store, vault: Path) -> None:
    isolate()
    s = store.MemoryStore(vault)
    s.initialize()
    s.upsert_entry("fact", "proj", "cache-a", description="d")
    p = vault / "projects" / "proj" / "facts" / "cache-a.md"
    st = p.stat()
    text = p.read_text(encoding="utf-8")
    replacement = Path(str(p) + ".new")
    replacement.write_text(text.replace("cache-a", "cache-b"), encoding="utf-8")
    os.utime(replacement, ns=(st.st_atime_ns, st.st_mtime_ns))
    os.replace(replacement, p)
    entries = s.search_entries(project="proj")
    assert entries and entries[0]["content"] == "cache-b", entries


def check_legacy_profile(isolate, store, vault: Path) -> None:
    isolate()
    s = store.MemoryStore(vault)
    s.initialize()
    s.db.execute(
        "INSERT INTO entries (id, entry_type, project, content, tags, confidence, "
        "openspec_change_id, dedup_key, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        ("legacy-1", "profile", "legacy/../key", "old", "[]", 1.0, None,
         "profile:legacy/../key", "2026-01-01T00:00:00", "2026-01-01T00:00:00"),
    )
    s.db.commit()
    rows = s.get_profile("legacy/../key")
    assert rows and rows[0]["id"] == "legacy-1", rows


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        vault = make_vault(tmp)
        import store
        import server

        def isolate():
            importlib.reload(store)
            importlib.reload(server)

        check_bad_keys(store, server, vault)
        check_valid_keys(store, vault)
        check_reads(isolate, store, vault)
        check_symlinks(isolate, store, vault)
        check_cache_freshness(isolate, store, vault)
        check_legacy_profile(isolate, store, vault)
        check_root_and_dir_types(isolate, store, server, vault)
        check_index_and_source_links(isolate, store, vault)
        check_storage_leaves(store, vault.parent)
        check_stale_mapping(isolate, store, vault)
    print("ok: project path containment")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
