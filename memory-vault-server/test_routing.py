"""Synthetic routing, context and MCP authorization regression tests."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import MCPError

from routing import CONTEXT_LIMIT, MemoryRouter, RoutingError, context_packet, load_config
from store import MemoryStore
from vault_admin import main as admin_main

SERVER = Path(__file__).resolve().parent
STARTER = SERVER.parent / "memory-vault"


class RoutingTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="mem-routing-")
        self.root = Path(self.temp.name)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.vaults = {}
        for name in ("personal", "shared", "work"):
            vault = self.root / name
            vault.mkdir()
            shutil.copyfile(STARTER / "type-registry.yaml", vault / "type-registry.yaml")
            store = MemoryStore(vault)
            store.initialize()
            self.vaults[name] = store
        self.vaults["personal"].upsert_entry("decision", "local", "Cache local decisions", tags=["cache"])
        self.vaults["personal"].upsert_entry("fact", "other", "Cache other project", tags=["cache"])
        self.vaults["shared"].upsert_entry("learning", "library", "Cache shared learning", tags=["cache"])
        self.vaults["work"].upsert_entry("fact", "private", "Cache confidential work", tags=["cache"])
        self.config = {"version": 1, "vaults": {
            name: {"path": str(store.storage_path), "description": name}
            for name, store in self.vaults.items()
        }, "workspaces": {str(self.workspace): {"project": "local", "default_vault": "personal",
            "read_vaults": ["personal", "shared"], "write_vaults": ["personal"]}}}
        self.config_path = self.root / "vaults.json"
        self.save()

    def save(self):
        self.config_path.write_text(json.dumps(self.config), encoding="utf-8")

    def tearDown(self):
        for store in self.vaults.values():
            store.db.close()
        self.temp.cleanup()

    def test_context_is_local_by_default_and_thematic_when_requested(self):
        router = MemoryRouter(self.config_path, str(self.workspace))
        try:
            packet = context_packet(router, {})
            self.assertEqual(len(packet["entries"]), 1)
            self.assertEqual(packet["related"], [])
            self.assertIn("No stored profile", packet["warnings"][0])
            packet = context_packet(router, {"query": "cache"})
            self.assertEqual({entry["vault_id"] for entry in packet["related"]}, {"personal", "shared"})
            self.assertNotIn("confidential", json.dumps(packet))
            self.assertNotIn("work", router.stores)
            entry = packet["entries"][0]
            indexed = self.vaults["personal"].db.execute("SELECT id FROM entries WHERE project='local'").fetchone()[0]
            self.assertEqual(entry["entry_id"], indexed)
        finally:
            router.close()

    def test_no_implicit_permissions_and_binding_is_frozen(self):
        router = MemoryRouter(self.config_path, str(self.workspace))
        try:
            for vault in ("work", "missing", "", "../work", False):
                with self.assertRaises(RoutingError) as result:
                    router.resolve(vault)
                self.assertEqual(result.exception.code, "vault_unavailable")
            with self.assertRaises(RoutingError):
                router.resolve("shared", write=True)
            self.config["workspaces"][str(self.workspace)]["read_vaults"].append("work")
            self.save()
            with self.assertRaises(RoutingError):
                router.resolve("work")
        finally:
            router.close()

    def test_search_identity_matches_writes_exports_and_context(self):
        store = self.vaults["personal"]
        saved = store.upsert_entry("fact", "org/repo", "Checkpoint identity marker", tags=["cache"])
        for params in ({}, {"tags": ["cache"]}, {"query": "identity"}):
            rows = store.search_entries(project="org/repo", **params)
            self.assertEqual([entry["id"] for entry in rows], [saved["id"]])
        self.assertEqual(store.export_entries("org/repo")[0]["id"], saved["id"])
        packet = context_packet(store, {"project": "org/repo"})
        self.assertEqual(packet["entries"][0]["entry_id"], saved["id"])
        scanned = store.search_entries(project="org/repo")[0]
        preview = store.update_memory_tags("org/repo", "fact", scanned["id"], ["cache"], dry_run=True)
        self.assertEqual(preview["id"], saved["id"])

    def test_search_keeps_legacy_identity_without_a_file_mapping(self):
        store = self.vaults["personal"]
        saved = store.upsert_entry("fact", "local", "Legacy checkpoint identity", tags=["cache"])
        store.db.execute("DELETE FROM entry_files WHERE entry_id = ?", (saved["id"],))
        store.db.commit()
        rows = store.search_entries(project="local", entry_type="fact")
        self.assertEqual([entry["id"] for entry in rows], [saved["id"]])

    def test_scan_keeps_mapped_identity_and_live_markdown(self):
        store = self.vaults["personal"]
        saved = store.upsert_entry("fact", "local", "Original checkpoint body", tags=["cache"])
        self.assertEqual(store.search_entries(project="local", entry_type="fact")[0]["id"], saved["id"])
        relative = store.db.execute("SELECT relpath FROM entry_files WHERE entry_id = ?", (saved["id"],)).fetchone()[0]
        document = store.storage_path / relative
        document.write_text(document.read_text().replace("Original checkpoint body", "Hand-edited checkpoint body"))
        store.db.execute("PRAGMA query_only = ON")
        rows = store.search_entries(project="local", entry_type="fact")
        self.assertEqual(rows[0]["id"], saved["id"])
        self.assertEqual(rows[0]["content"], "Hand-edited checkpoint body")
        self.assertNotIn("Hand-edited", store.search_entries(project="local", query="checkpoint")[0]["content"])

    def test_context_does_not_resolve_identity_once_per_entry(self):
        store = self.vaults["personal"]
        for number in range(8):
            store.upsert_entry("fact", "local", f"Checkpoint performance marker {number}", tags=["cache"])
        statements = []
        store.db.set_trace_callback(statements.append)
        try:
            packet = context_packet(store, {"project": "local", "query": "checkpoint"})
        finally:
            store.db.set_trace_callback(None)
        self.assertEqual(len(packet["entries"]), 3)
        identity_reads = [statement for statement in statements if "SELECT entry_id FROM entry_files WHERE relpath" in statement]
        self.assertEqual(identity_reads, [])

    def test_unindexed_duplicate_does_not_steal_a_mapped_identity(self):
        store = self.vaults["personal"]
        saved = store.upsert_entry("fact", "local", "Duplicate checkpoint body", tags=["cache"])
        relative = store.db.execute("SELECT relpath FROM entry_files WHERE entry_id = ?", (saved["id"],)).fetchone()[0]
        original = store.storage_path / relative
        shutil.copyfile(original, original.with_name("unindexed-copy.md"))
        rows = store.search_entries(project="local", entry_type="fact")
        self.assertEqual({entry["id"] for entry in rows}, {saved["id"], "unindexed-copy"})

    def test_identity_cache_observes_same_connection_and_external_writes(self):
        store = self.vaults["personal"]
        saved = store.upsert_entry("fact", "local", "Identity cache invalidation", tags=["cache"])
        relative = store.db.execute("SELECT relpath FROM entry_files WHERE entry_id = ?", (saved["id"],)).fetchone()[0]
        self.assertEqual(store.search_entries(project="local", entry_type="fact")[0]["id"], saved["id"])
        peer = MemoryStore(store.storage_path)
        peer.initialize()
        try:
            current_id = saved["id"]
            for writer, next_id in ((store, "same-connection-id"), (peer, "external-connection-id")):
                with writer.db:
                    writer.db.execute("DELETE FROM entry_files WHERE entry_id = ?", (current_id,))
                    writer.db.execute("UPDATE entries SET id = ? WHERE id = ?", (next_id, current_id))
                    writer.db.execute("INSERT INTO entry_files VALUES (?, ?)", (next_id, relative))
                self.assertEqual(store.search_entries(project="local", entry_type="fact")[0]["id"], next_id)
                current_id = next_id
        finally:
            peer.db.close()

    def test_identity_cache_does_not_keep_rolled_back_reads(self):
        store = self.vaults["personal"]
        saved = store.upsert_entry("fact", "local", "Identity rollback marker", tags=["cache"])
        with store.db:
            store.db.execute("DELETE FROM entry_files WHERE entry_id = ?", (saved["id"],))
            store.db.execute("DELETE FROM entries WHERE id = ?", (saved["id"],))
            provisional = store.search_entries(project="local", entry_type="fact")[0]["id"]
            self.assertNotEqual(provisional, saved["id"])
            store.db.rollback()
        self.assertEqual(store.search_entries(project="local", entry_type="fact")[0]["id"], saved["id"])

    def test_identity_lookups_are_batched_and_cached(self):
        store = self.vaults["personal"]
        for number in range(8):
            store.upsert_entry("fact", "local", f"Batched identity {number}", tags=["cache"])
        statements = []
        store.db.set_trace_callback(statements.append)
        try:
            first = store.search_entries(project="local")
            cold_reads = [statement for statement in statements if "JOIN entries e ON e.id = f.entry_id" in statement]
            self.assertEqual(len(cold_reads), 1)
            statements.clear()
            self.assertEqual(store.search_entries(project="local"), first)
            warm_reads = [statement for statement in statements if "JOIN entries e ON e.id = f.entry_id" in statement]
            self.assertEqual(warm_reads, [])
        finally:
            store.db.set_trace_callback(None)

    def test_recall_keeps_old_conventions_and_reserves_thematic_context(self):
        store = self.vaults["personal"]
        store.upsert_entry("convention", "local", "Always preserve cached scope")
        for number in range(50):
            store.upsert_entry("fact", "local", f"Cache noisy fact {number} " + "detail " * 400)
        packet = context_packet(store, {"project": "local"})
        self.assertIn("convention", {entry["entry_type"] for entry in packet["entries"]})
        router = MemoryRouter(self.config_path, str(self.workspace))
        try:
            packet = context_packet(router, {"query": "cache"})
            self.assertEqual({entry["vault_id"] for entry in packet["related"]}, {"personal", "shared"})
            self.assertTrue(packet["truncated"])
        finally:
            router.close()

    def test_unknown_workspace_does_not_open_any_vault(self):
        unknown = self.root / "unknown"
        unknown.mkdir()
        router = MemoryRouter(self.config_path, str(unknown))
        with self.assertRaises(RoutingError) as result:
            context_packet(router, {})
        self.assertEqual(result.exception.code, "setup_required")
        self.assertEqual(router.stores, {})

    def test_new_workspace_binding_requires_reconnection(self):
        unknown = self.root / "unknown"
        unknown.mkdir()
        router = MemoryRouter(self.config_path, str(unknown))
        self.config["workspaces"][str(unknown)] = self.config["workspaces"][str(self.workspace)]
        self.save()
        try:
            for arguments in ({}, {"project": "local"}, {"vault_id": "personal"}):
                with self.subTest(arguments=arguments):
                    with self.assertRaises(RoutingError) as result:
                        context_packet(router, arguments)
                    self.assertEqual(result.exception.code, "setup_required")
                    self.assertEqual(router.stores, {})
        finally:
            router.close()
        reconnected = MemoryRouter(self.config_path, str(unknown))
        try:
            packet = context_packet(reconnected, {})
            self.assertEqual(packet["project"], "local")
            self.assertTrue(packet["entries"])
        finally:
            reconnected.close()

    def test_unavailable_registered_vault_never_falls_back(self):
        router = MemoryRouter(self.config_path, str(self.workspace))
        registry = self.vaults["personal"].storage_path / "type-registry.yaml"
        registry.unlink()
        with self.assertRaises(RoutingError) as result:
            router.resolve()
        self.assertEqual(result.exception.code, "vault_unavailable")
        self.assertEqual(router.stores, {})

    def test_independent_registries_and_cache(self):
        alternate = self.root / "alternate"
        alternate.mkdir()
        registry = (STARTER / "type-registry.yaml").read_text().replace("name: Fact", "name: Record").replace("directory: facts", "directory: records")
        (alternate / "type-registry.yaml").write_text(registry)
        store = MemoryStore(alternate)
        store.initialize()
        try:
            store.upsert_entry("fact", "local", "Alternate fact")
            self.assertTrue((alternate / "projects/local/records").is_dir())
            self.assertEqual(store.search_entries(project="local")[0]["entry_type"], "fact")
            self.assertEqual(self.vaults["personal"].search_entries(project="other")[0]["entry_type"], "fact")
        finally:
            store.db.close()

    def test_packet_budget_and_legacy_project_requirement(self):
        store = self.vaults["personal"]
        store.upsert_profile("local", "Profile " + "猫" * 20000)
        for number in range(30):
            store.upsert_entry("fact", "local", f"Fact {number} " + "é" * 4000)
        packet = context_packet(store, {"project": "local"})
        self.assertLessEqual(len(json.dumps(packet, ensure_ascii=False)), CONTEXT_LIMIT)
        self.assertTrue(packet["truncated"])
        with self.assertRaises(ValueError):
            context_packet(store, {})

    def test_context_reference_survives_a_hand_edit(self):
        store = self.vaults["personal"]
        before = context_packet(store, {"project": "local"})["entries"][0]
        path = next((store.storage_path / "projects/local/decisions").glob("*.md"))
        path.write_text(path.read_text().replace("Cache local decisions", "Updated by hand"))
        after = context_packet(store, {"project": "local"})["entries"][0]
        self.assertEqual(after["entry_id"], before["entry_id"])
        self.assertEqual(after["content"], "Updated by hand")

    def test_invalid_config_never_falls_back(self):
        self.config["vaults"]["work"]["path"] = str(self.root / "personal/subdir")
        (self.root / "personal/subdir").mkdir()
        self.save()
        with self.assertRaises(ValueError):
            load_config(self.config_path)
        self.config_path.write_text('{"version":1,"version":1}')
        with self.assertRaises(ValueError):
            load_config(self.config_path)

    def test_admin_binding_is_explicit(self):
        self.assertEqual(admin_main(["--config", str(self.config_path), "workspace", "bind", str(self.workspace),
            "--project", "new-project", "--default", "personal", "--read", "personal", "shared"]), 0)
        self.assertEqual(load_config(self.config_path)["workspaces"][str(self.workspace)]["project"], "new-project")

    def test_mcp_onboarding_then_reconnect_preserves_the_authorized_scope(self):
        unknown = self.root / "recruiting"
        unknown.mkdir()

        async def exercise():
            params = StdioServerParameters(command=sys.executable, args=["-B", str(SERVER / "server.py")],
                env={**os.environ, "MEMORY_VAULTS_CONFIG": str(self.config_path), "MEMORY_WORKSPACE": str(unknown)})
            async with stdio_client(params) as streams:
                async with ClientSession(*streams) as session:
                    await session.initialize()
                    result = await session.call_tool("get_context", {})
                    self.assertTrue(result.is_error)
                    failure = json.loads(result.content[0].text)
                    self.assertEqual(failure["code"], "setup_required")
                    self.assertIn(str(unknown), failure["message"])
                    self.assertIn("connection started", failure["message"])
                    self.assertEqual(admin_main(["--config", str(self.config_path), "workspace", "bind", str(unknown),
                        "--project", "recruiting", "--default", "personal", "--read", "personal"]), 0)
                    for arguments in ({}, {"project": "local"}, {"vault_id": "work"}):
                        result = await session.call_tool("get_context", arguments)
                        self.assertTrue(result.is_error)
                        self.assertEqual(json.loads(result.content[0].text)["code"], "setup_required")

            async with stdio_client(params) as streams:
                async with ClientSession(*streams) as session:
                    await session.initialize()
                    result = await session.call_tool("get_context", {"query": "cache"})
                    self.assertFalse(result.is_error)
                    packet = json.loads(result.content[0].text)
                    self.assertEqual(packet["binding"]["workspace"], str(unknown))
                    self.assertEqual(packet["binding"]["project"], "recruiting")
                    self.assertEqual(packet["binding"]["read_vaults"], ["personal"])
                    self.assertEqual(packet["binding"]["write_vaults"], ["personal"])
                    self.assertTrue(packet["related"])
                    self.assertEqual({entry["vault_id"] for entry in packet["related"]}, {"personal"})
                    self.assertNotIn("confidential", json.dumps(packet))
                    for tool, arguments in (("get_profile", {"vault_id": "work", "project": "private"}),
                                            ("store_fact", {"vault_id": "work", "content": "Never write this", "tags": ["cache"]})):
                        result = await session.call_tool(tool, arguments)
                        self.assertTrue(result.is_error)
                        self.assertEqual(json.loads(result.content[0].text)["code"], "vault_unavailable")

        asyncio.run(exercise())

    def test_mcp_enforces_every_data_tool(self):
        async def exercise():
            params = StdioServerParameters(command=sys.executable, args=["-B", str(SERVER / "server.py")],
                env={**os.environ, "MEMORY_PATH": str(self.root / "does-not-exist"),
                     "MEMORY_VAULTS_CONFIG": str(self.config_path), "MEMORY_WORKSPACE": str(self.workspace)})
            async with stdio_client(params) as streams:
                async with ClientSession(*streams) as session:
                    await session.initialize()
                    tools = (await session.list_tools()).tools
                    self.assertIn("get_context", [tool.name for tool in tools])
                    for tool in tools:
                        if tool.name in ("get_context", "get_profile", "search_memory", "list_tags", "export_memories", "ping"):
                            self.assertIsNotNone(tool.annotations, tool.name)
                            self.assertTrue(tool.annotations.read_only_hint, tool.name)
                            self.assertFalse(tool.annotations.destructive_hint, tool.name)
                            self.assertTrue(tool.annotations.idempotent_hint, tool.name)
                            self.assertFalse(tool.annotations.open_world_hint, tool.name)
                        else:
                            self.assertTrue(tool.annotations is None or not tool.annotations.read_only_hint, tool.name)
                        if tool.name in ("ping", "get_context"):
                            continue
                        result = await session.call_tool(tool.name, {"vault_id": "work"})
                        self.assertTrue(result.is_error, tool.name)
                        self.assertIn("vault_unavailable", result.content[0].text)
                    result = await session.call_tool("get_context", {})
                    self.assertFalse(result.is_error)
                    self.assertEqual(json.loads(result.content[0].text)["project"], "local")
                    result = await session.call_tool("search_memory", {"workspace": str(self.root / "work")})
                    self.assertTrue(result.is_error)
                    result = await session.call_tool("store_fact", {"content": "Never store this", "routing_conflict": True})
                    self.assertTrue(result.is_error)
                    saved = await session.call_tool("store_fact", {"content": "wirecheckpointidentity marker", "tags": ["cache"]})
                    self.assertFalse(saved.is_error)
                    saved_id = json.loads(saved.content[0].text)["id"]
                    for arguments in ({"project": "local", "entry_type": "fact"},
                                      {"project": "local", "query": "wirecheckpointidentity"}):
                        found = await session.call_tool("search_memory", arguments)
                        self.assertFalse(found.is_error)
                        self.assertEqual(json.loads(found.content[0].text)[0]["id"], saved_id)
                    preview = await session.call_tool("update_memory_tags", {
                        "project": "local", "entry_type": "fact", "id": saved_id, "tags": ["cache"],
                    })
                    self.assertFalse(preview.is_error)
                    self.assertEqual(json.loads(preview.content[0].text)["id"], saved_id)
        asyncio.run(exercise())

    def test_mcp_null_optional_arguments_preserve_defaults_and_permissions(self):
        async def exercise():
            params = StdioServerParameters(command=sys.executable, args=["-B", str(SERVER / "server.py")],
                env={**os.environ, "MEMORY_VAULTS_CONFIG": str(self.config_path), "MEMORY_WORKSPACE": str(self.workspace)})
            async with stdio_client(params) as streams:
                async with ClientSession(*streams) as session:
                    await session.initialize()
                    tools = {tool.name: tool for tool in (await session.list_tools()).tools}
                    for tool in tools.values():
                        required = tool.input_schema.get("required", [])
                        for key, schema in tool.input_schema["properties"].items():
                            if key not in required:
                                self.assertIn({"type": "null"}, schema["anyOf"], (tool.name, key))
                    self.assertEqual(tools["store_fact"].input_schema["properties"]["content"]["type"], "string")
                    result = await session.call_tool("get_context", {"project": None, "query": None})
                    self.assertFalse(result.is_error)
                    packet = json.loads(result.content[0].text)
                    self.assertEqual(packet["binding"]["project"], "local")
                    self.assertEqual(packet["binding"]["default_vault"], "personal")
                    arguments = {key: None for key in tools["store_fact"].input_schema["properties"]
                                 if key not in ("project", "content")}
                    arguments.update(project="local", content="Nullable synthetic MCP fact")
                    result = await session.call_tool("store_fact", arguments)
                    self.assertFalse(result.is_error)
                    receipt = json.loads(result.content[0].text)
                    self.assertEqual(receipt["project"], "local")
                    result = await session.call_tool("get_context", {})
                    self.assertIn(receipt["id"], [entry["entry_id"] for entry in json.loads(result.content[0].text)["entries"]])
                    result = await session.call_tool("update_memory_tags", {
                        "project": "local", "entry_type": "fact", "id": receipt["id"],
                        "tags": ["cache"], "dry_run": None, "expected_revision": None, "vault_id": None,
                    })
                    self.assertFalse(result.is_error)
                    preview = json.loads(result.content[0].text)
                    self.assertTrue(preview["dry_run"])
                    self.assertNotEqual(preview["before"], preview["after"])
                    result = await session.call_tool("update_memory_tags", {
                        "project": "local", "entry_type": "fact", "id": receipt["id"],
                    })
                    self.assertEqual(json.loads(result.content[0].text)["before"], preview["before"])
                    for overrides, code in (({"vault_id": "work"}, "vault_unavailable"),
                                            ({"routing_conflict": True}, "routing_conflict"),
                                            ({"workspace": None}, "permission_denied"),
                                            ({"project": None}, "invalid_arguments")):
                        result = await session.call_tool("store_fact", {**arguments, **overrides})
                        self.assertTrue(result.is_error)
                        self.assertEqual(json.loads(result.content[0].text)["code"], code)
                    for arguments in ({"project": "", "query": ""}, {"query": False}):
                        result = await session.call_tool("get_context", arguments)
                        self.assertTrue(result.is_error)
                        self.assertEqual(json.loads(result.content[0].text)["code"], "invalid_arguments")
                    result = await session.call_tool("get_context", {})
                    self.assertFalse(result.is_error)
        asyncio.run(exercise())

    def test_mcp_validates_read_arguments_and_search_result_bounds(self):
        async def exercise():
            params = StdioServerParameters(command=sys.executable, args=["-B", str(SERVER / "server.py")],
                env={**os.environ, "MEMORY_PATH": str(self.root / "does-not-exist"),
                     "MEMORY_VAULTS_CONFIG": str(self.config_path), "MEMORY_WORKSPACE": str(self.workspace)})
            async with stdio_client(params) as streams:
                async with ClientSession(*streams) as session:
                    await session.initialize()
                    invalid_calls = [
                        (tool, {"project": "local", field: value})
                        for tool, field in (("search_memory", "query"), ("list_tags", "query"),
                                            ("search_memory", "entry_type"), ("search_memory", "match"))
                        for value in (False, 0, [], {})
                    ]
                    invalid_calls.extend(
                        ("search_memory", {"project": "local", "max_results": value})
                        for value in (201, 0, -1, True, "2")
                    )
                    for tool, arguments in invalid_calls:
                        with self.subTest(tool=tool, arguments=arguments):
                            try:
                                result = await session.call_tool(tool, arguments)
                            except MCPError:
                                rejected = True
                            else:
                                rejected = result.is_error
                            ping = await session.call_tool("ping", {})
                            self.assertFalse(ping.is_error)
                            context = await session.call_tool("get_context", {})
                            self.assertFalse(context.is_error)
                            packet = json.loads(context.content[0].text)
                            self.assertEqual(packet["project"], "local")
                            self.assertEqual(packet["binding"]["default_vault"], "personal")
                            self.assertTrue(packet["entries"])
                            self.assertTrue(rejected, f"{tool} accepted {arguments!r}")
                    for maximum in (1, 200):
                        with self.subTest(max_results=maximum):
                            result = await session.call_tool("search_memory", {
                                "project": "local", "max_results": maximum})
                            self.assertFalse(result.is_error)
                            entries = json.loads(result.content[0].text)
                            self.assertEqual(len(entries), 1)
                            self.assertEqual(entries[0]["project"], "local")
                    result = await session.call_tool("export_memories", {"project": "local"})
                    self.assertFalse(result.is_error)
                    self.assertEqual(len(json.loads(result.content[0].text)), 1)
        asyncio.run(exercise())
        entries = self.vaults["personal"].search_entries(project="local", max_results=100000)
        self.assertEqual(len(entries), 1)


if __name__ == "__main__":
    unittest.main()
