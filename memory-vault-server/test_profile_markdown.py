"""Profile source-of-truth, identity, reconstruction and rollback contracts."""

import json
import shutil
import tempfile
import unittest
from pathlib import Path

from rebuild_index import rebuild
from store import MemoryStore, entry_file_relpath


class ProfileMarkdownTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="mem-profile-")
        self.root = Path(self.temp.name)
        starter = Path(__file__).resolve().parent.parent / "memory-vault"
        shutil.copyfile(starter / "type-registry.yaml", self.root / "type-registry.yaml")
        self.store = MemoryStore(self.root)
        self.store.initialize()

    def tearDown(self):
        if self.store._db is not None:
            self.store.db.close()
        self.temp.cleanup()

    def test_updates_one_portable_file_preserving_identity(self):
        first = self.store.upsert_profile("nested/project", "First profile", ["python"])
        relpath = entry_file_relpath(self.store.db, first["id"])
        second = self.store.upsert_profile("nested/project", "Updated profile", ["sqlite"])
        self.assertEqual(second["id"], first["id"])
        self.assertEqual(second["created_at"], first["created_at"])
        self.assertEqual(entry_file_relpath(self.store.db, first["id"]), relpath)
        self.assertEqual(len(list((self.root / "projects").rglob("profile.md"))), 1)
        parsed = self.store._parse_okf_file(self.root / relpath)
        self.assertEqual(parsed["id"], first["id"])
        self.assertEqual(parsed["content"], "Updated profile")
        self.assertEqual(json.loads(parsed["tags"]), ["python", "sqlite"])

    def test_full_rebuild_restores_profile_identity_content_and_dates(self):
        original = self.store.upsert_profile("nested/project", "Portable profile", ["python"])
        self.store.db.close()
        self.store._db = None
        for filename in ("memory.db", "memory.db-wal", "memory.db-shm"):
            (self.root / filename).unlink(missing_ok=True)
        self.assertEqual(rebuild(self.root), (1, 0, []))
        self.store.initialize()
        restored = self.store.get_profile("nested/project")[0]
        for key in ("id", "content", "created_at", "updated_at", "dedup_key"):
            self.assertEqual(restored[key], original[key])

    def test_legacy_materialization_preserves_all_entry_columns(self):
        self.store._insert_row("legacy-profile", "profile", "legacy", "Historical profile", '["python"]',
                               1.0, None, "profile:legacy", "2025-01-01", "2025-02-01")
        before = [tuple(row) for row in self.store.db.execute("SELECT * FROM entries")]
        self.assertEqual(self.store.materialize_profiles(), 1)
        self.assertEqual(self.store.materialize_profiles(), 0)
        self.assertEqual(before, [tuple(row) for row in self.store.db.execute("SELECT * FROM entries")])
        self.assertIsNotNone(entry_file_relpath(self.store.db, "legacy-profile"))

    def test_profiles_are_not_double_counted_or_included_in_default_search(self):
        self.store.upsert_profile("example", "Profile", ["python"])
        self.assertEqual(len(self.store.export_entries("example")), 1)
        self.assertEqual(self.store.search_entries(project="example"), [])
        self.assertEqual(len(self.store.search_entries(project="example", entry_type="profile")), 1)
        self.assertEqual(self.store.list_tags(project="example")["tags"][0]["count"], 1)

    def test_unindexed_markdown_conflict_is_never_deleted(self):
        path = self.root / "projects/example/profiles/profile.md"
        path.parent.mkdir(parents=True)
        path.write_text("Unindexed user document")
        with self.assertRaisesRegex(ValueError, "unindexed"):
            self.store.upsert_profile("example", "Replacement", ["python"])
        self.assertEqual(path.read_text(), "Unindexed user document")
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM entries").fetchone()[0], 0)

    def test_failed_database_write_rolls_back_profile_file_and_vocabulary(self):
        self.store.db.execute("CREATE TRIGGER reject_profile BEFORE INSERT ON entries BEGIN SELECT RAISE(ABORT, 'failure'); END")
        self.store.db.commit()
        with self.assertRaises(Exception):
            self.store.upsert_profile("example", "Rejected", ["new-tag"])
        self.assertFalse((self.root / "projects/example/profiles/profile.md").exists())
        self.assertFalse((self.root / "tag-vocabulary.json").exists())

    def test_profile_retrieval_reads_markdown_after_external_edit(self):
        profile = self.store.upsert_profile("example", "Before edit")
        path = self.root / entry_file_relpath(self.store.db, profile["id"])
        path.write_text(path.read_text().replace("Before edit", "After edit"))
        self.assertEqual(self.store.get_profile("example")[0]["content"], "After edit")

    def test_rebuild_preserves_legacy_source_project_metadata(self):
        source = self.store.store_source("https://example.test/reference", "Reference", "Reference", "link", content="Source body")
        self.store.db.execute("UPDATE entries SET project = '.memories' WHERE id = ?", (source["id"],))
        self.store.db.commit()
        self.assertEqual(rebuild(self.root), (0, 1, []))
        self.assertEqual(self.store.db.execute("SELECT project FROM entries WHERE id = ?", (source["id"],)).fetchone()[0], '.memories')

    def test_legacy_unsafe_project_is_read_only_and_never_materialized(self):
        self.store._insert_row("legacy-unsafe", "profile", "legacy/../key", "SQL-only historical profile", '[]',
                               1.0, None, "profile:legacy/../key", "2025-01-01", "2025-02-01")
        self.assertEqual(self.store.get_profile("legacy/../key")[0]["content"], "SQL-only historical profile")
        with self.assertRaises(ValueError):
            self.store.materialize_profiles()


if __name__ == "__main__":
    unittest.main()
