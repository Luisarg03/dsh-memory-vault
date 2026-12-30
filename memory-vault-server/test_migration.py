"""Copy-only migration tests against isolated synthetic vaults."""

import json
import shutil
import tempfile
import unittest
from pathlib import Path

from migration import inventory, migrate
from store import MemoryStore


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="mem-migration-")
        self.root = Path(self.temp.name)
        starter = Path(__file__).resolve().parent.parent / "memory-vault"
        self.stores = []
        for name in ("source", "destination"):
            vault = self.root / name
            vault.mkdir()
            shutil.copyfile(starter / "type-registry.yaml", vault / "type-registry.yaml")
            store = MemoryStore(vault)
            store.initialize()
            self.stores.append(store)
        self.source, self.destination = self.stores
        self.fact = self.source.upsert_entry("fact", "nested/project", "Keep this fact", tags=["local"])
        self.profile = self.source.upsert_profile("nested/project", "SQLite-only profile")
        self.source.upsert_entry("decision", "unselected", "Private work fact", tags=["private-work"])
        self.source_entry = self.source.store_source("https://example.test/source", "Reference", "Explicit source", "article", content="Original reference")
        self.manifest = {"version": 1, "source": str(self.source.storage_path),
                         "destination": str(self.destination.storage_path), "projects": ["nested/project"]}

    def tearDown(self):
        for store in self.stores:
            store.db.close()
        self.temp.cleanup()

    def apply(self):
        return migrate(self.manifest, apply=True, ack_writers_stopped=True, backup_root=str(self.root / "backups"))

    def test_dry_run_does_not_copy_and_inventory_has_no_content(self):
        report = migrate(self.manifest)
        self.assertTrue(report["dry_run"])
        self.assertEqual(report["counts"], {"profile": 1, "fact": 1})
        self.assertEqual(self.destination.db.execute("SELECT COUNT(*) FROM entries").fetchone()[0], 0)
        self.assertNotIn("Keep this fact", json.dumps(inventory(str(self.source.storage_path))))

    def test_copy_preserves_rows_profiles_and_is_idempotent(self):
        source_before = [tuple(row) for row in self.source.db.execute("SELECT * FROM entries ORDER BY id")]
        first = self.apply()
        self.destination.db.execute("DELETE FROM entry_files")
        self.destination.db.commit()
        second = self.apply()
        self.assertTrue(first["verified"] and second["verified"])
        self.assertEqual(self.destination.get_profile("nested/project")[0]["content"], "SQLite-only profile")
        self.assertEqual(self.destination.db.execute("SELECT COUNT(*) FROM entries").fetchone()[0], 2)
        self.assertEqual(source_before, [tuple(row) for row in self.source.db.execute("SELECT * FROM entries ORDER BY id")])
        self.assertNotIn("private-work", (self.destination.storage_path / "tag-vocabulary.json").read_text())
        self.assertTrue((Path(first["backup"]) / "source/manifest.json").is_file())
        self.assertEqual(self.destination.db.execute("SELECT COUNT(*) FROM entry_files").fetchone()[0], 2)

    def test_sources_and_originals_are_explicit(self):
        self.manifest["source_ids"] = [self.source_entry["id"]]
        (self.source.storage_path / "raw/original.bin").write_bytes(b"original")
        self.manifest["files"] = ["raw/original.bin"]
        self.apply()
        self.assertEqual(self.destination.db.execute("SELECT COUNT(*) FROM entries WHERE entry_type='source'").fetchone()[0], 1)
        self.assertEqual((self.destination.storage_path / "raw/original.bin").read_bytes(), b"original")

    def test_conflicts_abort_without_merging(self):
        self.destination.upsert_entry("fact", "nested/project", "Keep this fact")
        with self.assertRaisesRegex(ValueError, "identity conflict"):
            migrate(self.manifest)
        self.assertEqual(self.destination.db.execute("SELECT COUNT(*) FROM entries").fetchone()[0], 1)

    def test_entry_exceptions_and_unknown_projects(self):
        self.manifest["exclude_entry_ids"] = [self.fact["id"]]
        self.assertEqual(migrate(self.manifest)["counts"], {"profile": 1})
        self.manifest["projects"] = ["typo"]
        with self.assertRaises(ValueError):
            migrate(self.manifest)

    def test_failure_rolls_back_rows_files_and_vocabulary(self):
        self.destination.db.execute("CREATE TRIGGER reject_migration BEFORE INSERT ON entries BEGIN SELECT RAISE(ABORT, 'test failure'); END")
        self.destination.db.commit()
        with self.assertRaises(Exception):
            self.apply()
        self.assertEqual(self.destination.db.execute("SELECT COUNT(*) FROM entries").fetchone()[0], 0)
        self.assertEqual(list((self.destination.storage_path / "projects").rglob("*.md")), [])
        self.assertFalse((self.destination.storage_path / "tag-vocabulary.json").exists())

    def test_apply_requires_explicit_ack_and_external_backups(self):
        with self.assertRaises(ValueError):
            migrate(self.manifest, apply=True)
        with self.assertRaises(ValueError):
            migrate(self.manifest, apply=True, ack_writers_stopped=True, backup_root=str(self.source.storage_path / "backup"))

    def test_path_escape_and_divergent_markdown_fail_preflight(self):
        self.manifest["files"] = ["raw/../../outside.bin"]
        with self.assertRaises(ValueError):
            migrate(self.manifest)
        self.manifest.pop("files")
        path = next((self.source.storage_path / "projects/nested/project/facts").glob("*.md"))
        path.write_text(path.read_text().replace("Keep this fact", "Different body"))
        with self.assertRaisesRegex(ValueError, "diverge"):
            migrate(self.manifest)


if __name__ == "__main__":
    unittest.main()
