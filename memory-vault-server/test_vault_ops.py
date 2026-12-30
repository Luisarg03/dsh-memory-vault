"""Backup coordination and restore tests using isolated synthetic vaults."""

import contextlib
import io
import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import tags
import vault_ops
from store import MemoryStore


class BackupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="mem-backup-")
        self.root = Path(self.temp.name)
        self.vault = self.root / "source"
        self.vault.mkdir()
        starter = Path(__file__).resolve().parent.parent / "memory-vault"
        shutil.copyfile(starter / "type-registry.yaml", self.vault / "type-registry.yaml")
        self.store = MemoryStore(self.vault)
        self.store.initialize()
        self.store.upsert_entry("fact", "example", "Durable fact")
        self.store.upsert_profile("example", "SQLite-only profile")
        self.dest = self.root / "backup"

    def tearDown(self):
        self.store.db.close()
        self.temp.cleanup()

    def backup(self, *, online=True, ack=False):
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return vault_ops.cmd_backup(SimpleNamespace(
                vault=str(self.vault), dest=str(self.dest), online=online,
                ack_writers_stopped=ack))

    def test_requires_explicit_coordination(self):
        self.assertEqual(self.backup(online=False), 2)
        self.assertFalse(self.dest.exists())
        with self.assertRaisesRegex(ValueError, "not both"):
            self.backup(ack=True)

    def test_online_roundtrip_preserves_markdown_and_profiles_with_open_client(self):
        self.assertEqual(self.backup(), 0)
        manifest = json.loads((self.dest / "manifest.json").read_text())
        self.assertEqual(manifest["backup_mode"], "online_locked")
        restored = self.root / "restored"
        with contextlib.redirect_stdout(io.StringIO()):
            result = vault_ops.cmd_restore(SimpleNamespace(
                snapshot=str(self.dest), vault=str(restored), ack_writers_stopped=True))
        self.assertEqual(result, 0)
        self.assertEqual(vault_ops._row_counts(restored / "memory.db"),
                         vault_ops._row_counts(self.vault / "memory.db"))
        for rel, digest in manifest["files"].items():
            self.assertEqual(vault_ops._sha256(restored / rel), digest)
        with contextlib.closing(sqlite3.connect(restored / "memory.db")) as connection:
            profile = connection.execute("SELECT content FROM entries WHERE entry_type = 'profile'").fetchone()[0]
        self.assertEqual(profile, "SQLite-only profile")
        self.assertEqual(self.store.get_profile("example")[0]["content"], "SQLite-only profile")

    @unittest.skipIf(tags.fcntl is None, "requires flock")
    def test_online_holds_cross_process_writer_lock(self):
        copy_tree = vault_ops._copy_tree

        def inspect_lock(vault, dest):
            script = (
                "import fcntl, sys; "
                "lock = open(sys.argv[1], 'rb'); "
                "fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)"
            )
            probe = subprocess.run([sys.executable, "-c", script, str(vault / ".lock")],
                                   capture_output=True, timeout=10)
            self.assertNotEqual(probe.returncode, 0)
            self.assertIn(b"BlockingIOError", probe.stderr)
            return copy_tree(vault, dest)

        with patch.object(vault_ops, "_copy_tree", side_effect=inspect_lock):
            self.assertEqual(self.backup(), 0)

    def test_uncoordinated_database_write_rejects_snapshot(self):
        copy_tree = vault_ops._copy_tree

        def change_database(vault, dest):
            result = copy_tree(vault, dest)
            self.store.db.execute("UPDATE entries SET content = 'Changed outside lock' WHERE entry_type = 'profile'")
            self.store.db.commit()
            return result

        with patch.object(vault_ops, "_copy_tree", side_effect=change_database):
            with self.assertRaisesRegex(ValueError, "changed during online backup"):
                self.backup()
        self.assertFalse((self.dest / "manifest.json").exists())

    def test_uncoordinated_file_write_rejects_snapshot(self):
        copy_tree = vault_ops._copy_tree

        def change_file(vault, dest):
            result = copy_tree(vault, dest)
            (vault / "new-file.md").write_text("Concurrent edit")
            return result

        with patch.object(vault_ops, "_copy_tree", side_effect=change_file):
            with self.assertRaisesRegex(ValueError, "changed during online backup"):
                self.backup()
        self.assertFalse((self.dest / "manifest.json").exists())

    def test_online_refuses_without_file_lock_support(self):
        with patch.object(tags, "fcntl", None):
            with self.assertRaisesRegex(ValueError, "interprocess file locking"):
                self.backup()
        self.assertFalse(self.dest.exists())

    def test_offline_backup_remains_compatible(self):
        self.assertEqual(self.backup(online=False, ack=True), 0)
        self.assertTrue(json.loads((self.dest / "manifest.json").read_text())["snapshot_rows_match"])

    def test_destination_symlink_cannot_point_inside_source(self):
        self.dest.symlink_to(self.vault / "nested", target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "external"):
            self.backup()


if __name__ == "__main__":
    unittest.main()
