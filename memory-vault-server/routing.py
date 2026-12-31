"""Workspace-bound vault routing and bounded, read-only context retrieval."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
from pathlib import Path

from store import MemoryStore, _tags_list, validate_project_key

DEFAULT_CONFIG = Path.home() / ".config/dsh-memory-vault/vaults.json"
CONTEXT_LIMIT = 12_000


class RoutingError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate configuration key: {key}")
        result[key] = value
    return result


def canonical_directory(value: object) -> str:
    if not isinstance(value, str) or not Path(value).is_absolute():
        raise ValueError("directory must be an absolute path")
    path = Path(value).resolve(strict=True)
    if not path.is_dir():
        raise ValueError("directory must exist")
    return str(path)


def validate_config(config: dict) -> dict:
    if not isinstance(config, dict) or type(config.get("version")) is not int or config["version"] != 1:
        raise ValueError("unsupported vault configuration version")
    if not isinstance(config.get("vaults"), dict) or not isinstance(config.get("workspaces"), dict):
        raise ValueError("vaults and workspaces must be objects")
    roots = []
    for vault_id, vault in config["vaults"].items():
        if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", vault_id):
            raise ValueError("invalid vault ID")
        if not isinstance(vault, dict) or not isinstance(vault.get("description"), str) or not vault["description"].strip():
            raise ValueError("vault requires a description of its independent scope")
        root = Path(canonical_directory(vault.get("path")))
        if any(root.is_relative_to(other) or other.is_relative_to(root) for other in roots):
            raise ValueError("vault roots must not overlap")
        roots.append(root)
        vault["path"] = str(root)
    canonical_workspaces = {}
    for workspace, binding in config["workspaces"].items():
        root = canonical_directory(workspace)
        if root in canonical_workspaces or not isinstance(binding, dict):
            raise ValueError("duplicate or invalid workspace binding")
        validate_project_key(binding.get("project"))
        for permission in ("read_vaults", "write_vaults"):
            ids = binding.get(permission)
            if not isinstance(ids, list) or not all(isinstance(item, str) for item in ids):
                raise ValueError(f"{permission} must be a list of vault IDs")
            if len(ids) != len(set(ids)) or not set(ids).issubset(config["vaults"]):
                raise ValueError("duplicate or unknown vault in workspace permissions")
        default = binding.get("default_vault")
        if not isinstance(default, str) or default not in binding["read_vaults"] or default not in binding["write_vaults"]:
            raise ValueError("default vault requires read and write authorization")
        canonical_workspaces[root] = binding
    config["workspaces"] = canonical_workspaces
    return config


def load_config(path: str | Path) -> dict:
    return validate_config(json.loads(Path(path).read_text(encoding="utf-8"), object_pairs_hook=_unique_object))


class MemoryRouter:
    def __init__(self, config_path: str | Path, workspace: str):
        self.config = load_config(config_path)
        self.workspace = canonical_directory(workspace)
        self.binding = self.config["workspaces"].get(self.workspace)
        self.stores: dict[str, MemoryStore] = {}
        self.revision = hashlib.sha256(json.dumps(self.config, sort_keys=True).encode()).hexdigest()

    def require_binding(self) -> dict:
        if self.binding is None:
            raise RoutingError("setup_required", f"This MCP connection started without a binding for workspace {self.workspace!r}. If it is already registered, reconnect this MCP connection; do not register it again. Otherwise explicitly bind it with cli.py, then reconnect. Tool arguments cannot reload the connection binding.")
        return self.binding

    def binding_info(self) -> dict:
        binding = self.require_binding()
        return {"workspace": self.workspace, **binding, "revision": self.revision}

    def resolve(self, vault_id=None, *, write=False) -> tuple[str, MemoryStore]:
        binding = self.require_binding()
        if vault_id is None:
            vault_id = binding["default_vault"]
        permission = "write_vaults" if write else "read_vaults"
        if not isinstance(vault_id, str) or vault_id not in binding[permission]:
            raise RoutingError("vault_unavailable", "Vault is unavailable for this operation.")
        if vault_id not in self.stores:
            root = Path(self.config["vaults"][vault_id]["path"])
            if not root.is_dir() or root.resolve() != root or not (root / "type-registry.yaml").is_file():
                raise RoutingError("vault_unavailable", "Vault is unavailable for this operation.")
            store = MemoryStore(root)
            try:
                store.initialize()
            except (ValueError, OSError, RuntimeError, sqlite3.Error) as error:
                if store._db is not None:
                    store.db.close()
                raise RoutingError("vault_unavailable", "Vault could not be opened; ask its administrator to diagnose it.") from error
            self.stores[vault_id] = store
        return vault_id, self.stores[vault_id]

    def close(self):
        for store in self.stores.values():
            store.db.close()
        self.stores.clear()


def router_from_env() -> MemoryRouter | None:
    config = os.environ.get("MEMORY_VAULTS_CONFIG", "")
    if not config:
        return None
    workspace = os.environ.get("MEMORY_WORKSPACE", "")
    if not workspace:
        raise ValueError("MEMORY_WORKSPACE is required when routing is enabled")
    return MemoryRouter(config, workspace)


def context_packet(store: MemoryStore | MemoryRouter, params: dict) -> dict:
    query = params.get("query")
    if query is not None and (not isinstance(query, str) or not query.strip()):
        raise ValueError("query must be a non-empty string when provided")
    if isinstance(store, MemoryRouter):
        binding = store.binding_info()
        vault_id, primary = store.resolve()
        project = params.get("project", binding["project"])
    else:
        binding = None
        vault_id, primary = "legacy", store
        project = params.get("project")
    project = validate_project_key(project)
    packet = {"binding": binding, "project": project, "profile": [], "entries": [],
              "related": [], "truncated": False, "warnings": []}
    if len(json.dumps(packet, ensure_ascii=False)) > CONTEXT_LIMIT - 200:
        raise RoutingError("context_scope_too_large", "Workspace metadata exceeds the context budget; reduce this connection's scope.")
    profiles = primary.get_profile(project)
    if not profiles:
        packet["warnings"].append("No stored profile for this project.")
    priority = ("convention", "decision", "fact", "learning")
    if query:
        entries = primary.search_entries(project=project, query=query, max_results=40)
    else:
        entries = []
        for kind in (*priority, "context", "idea"):
            if kind in primary.valid_types:
                group = primary.search_entries(project=project, entry_type=kind, max_results=7)
                packet["truncated"] |= len(group) > 6
                entries.extend(group[:6])

    def append(section, entry, origin, content_limit=1600):
        record = {"vault_id": origin, "project": entry["project"], "entry_id": entry["id"],
                  "entry_type": entry["entry_type"], "updated_at": entry.get("updated_at"),
                  "tags": _tags_list(entry.get("tags")), "description": str(entry.get("description") or "")[:300],
                  "content": entry["content"][:content_limit], "truncated": len(entry["content"]) > content_limit}
        packet[section].append(record)
        if len(json.dumps(packet, ensure_ascii=False)) > CONTEXT_LIMIT:
            packet[section].pop()
            packet["truncated"] = True
            return False
        packet["truncated"] |= record["truncated"]
        return True

    packet["truncated"] |= len(profiles) > 1
    for entry in profiles[:1]:
        if not append("profile", entry, vault_id):
            break
    if query and len(entries) > 3:
        packet["truncated"] = True
        entries = entries[:3]
    for entry in entries:
        if not append("entries", entry, vault_id):
            break
    if query:
        authorized = sorted(store.require_binding()["read_vaults"]) if isinstance(store, MemoryRouter) else [vault_id]
        groups = {}
        for origin in authorized:
            origin_store = store.resolve(origin)[1] if isinstance(store, MemoryRouter) else primary
            exclusions = [project] if origin == vault_id else None
            related = origin_store.search_entries(query=query, exclude_projects=exclusions, max_results=7)
            packet["truncated"] |= len(related) > 6
            groups[origin] = iter(related[:6])
        for rank in range(6):
            for origin, group in groups.items():
                entry = next(group, None)
                if entry is not None:
                    append("related", entry, origin, content_limit=600)
    return packet
