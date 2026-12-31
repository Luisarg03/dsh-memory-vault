"""MCP server exposing memory store tools via the Model Context Protocol.

Legacy storage tools (per openspec/specs/memory-mcp-server/spec.md):
    search_memory, store_decision, store_fact, store_learning,
    store_convention, store_profile, store_source, export_memories,
    get_profile, ping. Also exposes list_tags, update_memory_tags and get_context.

Note: `type-registry.yaml` also declares `context` and `idea`. They are valid
`entries.entry_type` values and legal filters here, but no `store_*` tool
creates them — nothing writes them today.

All reads are explicit (no background polling). Server validates storage
accessibility at startup.
"""

from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from mcp.server import Server
from mcp.server.lowlevel.server import ServerRequestContext
from mcp.server.stdio import stdio_server
from mcp.types import (
    CallToolRequestParams,
    CallToolResult,
    ListToolsResult,
    PaginatedRequestParams,
    TextContent,
    Tool,
    ToolAnnotations,
)

from store import (
    MemoryStore,
    _first_non_heading_line,
    _tags_list,
    validate_project_key,
)
from routing import MemoryRouter, RoutingError, context_packet, router_from_env

# Observability log: append-only JSONL. Path is derived from MEMORY_PATH so the
# log lives next to the bundle, never blocking tool behavior.
_LOG_PATH: Path | None = None


def _log_path() -> Path:
    global _LOG_PATH
    if _LOG_PATH is not None:
        return _LOG_PATH
    from cli import get_memory_path

    base = get_memory_path()
    _LOG_PATH = base / "tool-calls.log"
    return _LOG_PATH


def _log_tool_call(tool_name: str, params: dict, *, path=None, elapsed_ms=None, response_chars=None) -> None:
    """Append a JSONL entry for each tool call. Silently ignore write errors."""
    try:
        entry = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "tool": tool_name,
            "project": params.get("project"),
            "entry_type": params.get("entry_type"),
            "vault_id": params.get("vault_id"),
            "elapsed_ms": elapsed_ms,
            "response_chars": response_chars,
        }
        path = path or _log_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a") as f:
            f.write(json.dumps(entry, default=str) + "\n")
    except Exception:
        pass


def _require(params: dict, key: str) -> str:
    val = params.get(key)
    if not val:
        raise ValueError(f"'{key}' is required and must not be empty")
    return val


def _string_list_arg(params: dict, name: str) -> list[str] | None:
    """Reject malformed arrays before they reach the store or SQLite."""
    values = params.get(name)
    if values is None:
        return None
    if not isinstance(values, list) or not all(isinstance(v, str) for v in values):
        raise ValueError(f"{name!r} must be a list of strings")
    return values


def _string_arg(params: dict, name: str) -> str | None:
    value = params.get(name)
    if value is not None and not isinstance(value, str):
        raise ValueError(f"{name!r} must be a string")
    return value


def _derive_description(content: str) -> str:
    """Derive a one-sentence description from the first non-heading line."""
    return _first_non_heading_line(content) or content[:120]


# ── Tool handlers (sync, return JSON strings) ──────────────────────────────


def handle_search_memory(store: MemoryStore, params: dict) -> str:
    # Read scoping is fail-closed: only an omitted key means "all projects".
    # Explicit '', False, 0, [] or whitespace must not widen a scoped query.
    project = params.get("project")
    entry_type = _string_arg(params, "entry_type") or None
    tags = _string_list_arg(params, "tags")
    query = _string_arg(params, "query") or None
    match = _string_arg(params, "match") or "any"
    max_results = params.get("max_results", 50)
    if not isinstance(max_results, int) or isinstance(max_results, bool) or not 1 <= max_results <= 200:
        raise ValueError("max_results must be an integer between 1 and 200")
    exclude_projects = _string_list_arg(params, "exclude_projects")
    results = store.search_entries(
        project=project,
        entry_type=entry_type,
        tags=tags,
        query=query,
        match=match,
        max_results=max_results,
        exclude_projects=exclude_projects,
    )
    # Normalize the wire shape: tags as a real list (never an escaped JSON
    # string) and a description on every row, derived from the content when
    # the frontmatter has none. source_url/source_kind stay best-effort.
    for r in results:
        r["tags"] = _tags_list(r.get("tags"))
        if not r.get("description"):
            r["description"] = _derive_description(r.get("content") or "")
    return json.dumps(results)


def handle_list_tags(store: MemoryStore, params: dict) -> str:
    query = _string_arg(params, "query") or None
    project = params.get("project")
    exclude_projects = _string_list_arg(params, "exclude_projects")
    limit = params.get("limit", 20)
    return json.dumps(
        store.list_tags(
            query=query,
            project=project,
            exclude_projects=exclude_projects,
            limit=limit,
        )
    )


def handle_update_memory_tags(store: MemoryStore, params: dict) -> str:
    raw_project = params.get("project")
    if raw_project is not None and raw_project != "":
        project = validate_project_key(raw_project)
    else:
        project = None
    entry_type = _require(params, "entry_type")
    entry_id = params.get("id") or params.get("entry_id")
    if not entry_id:
        raise ValueError("'id' is required and must not be empty")
    tags = _string_list_arg(params, "tags")
    dry_run = params.get("dry_run", True)
    if isinstance(dry_run, str):
        dry_run = dry_run.strip().lower() not in ("false", "0", "no")
    if not dry_run and tags is None:
        # Applying without `tags` would silently wipe every tag. Demand the
        # explicit list ([] still means "clear all").
        raise ValueError(
            "'tags' is required to apply (dry_run=false): "
            "pass an explicit list ([] clears all tags)"
        )
    expected_revision = params.get("expected_revision") or None
    return json.dumps(
        store.update_memory_tags(
            project=project,
            entry_type=entry_type,
            entry_id=entry_id,
            tags=tags,
            dry_run=bool(dry_run),
            expected_revision=expected_revision,
        )
    )


def _handle_store_typed(
    store: MemoryStore, params: dict, entry_type: str
) -> str:
    project = validate_project_key(_require(params, "project"))
    content = _require(params, "content")
    tags = _string_list_arg(params, "tags") or []
    description = params.get("description")
    if not description or not str(description).strip():
        description = _derive_description(content)
    openspec_change_id = params.get("openspec_change_id") or None
    confidence = params.get("confidence", 1.0)
    if confidence is None:
        confidence = 1.0
    entry = store.upsert_entry(
        entry_type=entry_type,
        project=project,
        content=content,
        tags=tags,
        description=str(description).strip(),
        confidence=float(confidence),
        openspec_change_id=openspec_change_id,
    )
    return json.dumps(entry)


def handle_store_decision(store: MemoryStore, params: dict) -> str:
    return _handle_store_typed(store, params, "decision")


def handle_store_fact(store: MemoryStore, params: dict) -> str:
    return _handle_store_typed(store, params, "fact")


def handle_store_learning(store: MemoryStore, params: dict) -> str:
    return _handle_store_typed(store, params, "learning")


def handle_store_convention(store: MemoryStore, params: dict) -> str:
    return _handle_store_typed(store, params, "convention")


def handle_store_profile(store: MemoryStore, params: dict) -> str:
    project = validate_project_key(_require(params, "project"))
    content = _require(params, "content")
    tags = _string_list_arg(params, "tags") or []
    entry = store.upsert_profile(project=project, content=content, tags=tags)
    return json.dumps(entry)


def handle_export_memories(store: MemoryStore, params: dict) -> str:
    project = _require(params, "project")
    entry_type = params.get("entry_type") or None
    results = store.export_entries(project=project, entry_type=entry_type)
    return json.dumps(results)


def handle_get_profile(store: MemoryStore, params: dict) -> str:
    # Reads stay permissive so historical profiles under legacy keys remain
    # retrievable; writes always go through validate_project_key.
    project = _require(params, "project")
    entry_type = params.get("entry_type") or None
    results = store.get_profile(project=project, entry_type=entry_type)
    return json.dumps(results)


def handle_ping(store: MemoryStore, params: dict) -> str:
    return json.dumps(
        {"status": "ok", "timestamp": datetime.now(timezone.utc).isoformat()}
    )


def handle_store_source(store: MemoryStore, params: dict) -> str:
    url = _require(params, "url")
    title = _require(params, "title")
    description = _require(params, "description")
    source_kind = _require(params, "source_kind")
    tags = _string_list_arg(params, "tags") or []
    content = params.get("content") or None
    supersedes = params.get("supersedes") or None
    result = store.store_source(
        url=url,
        title=title,
        description=description,
        source_kind=source_kind,
        tags=tags,
        content=content,
        supersedes=supersedes,
    )
    return json.dumps(result)


# ── Tool definitions (shared between list_tools and the wire-up) ──────────


def _tool_definitions(valid_types=None) -> list[Tool]:
    """Static tool definitions for the memory-server MCP surface."""
    valid_types = sorted(valid_types or {"decision", "fact", "learning", "convention", "profile", "source", "idea", "context"})
    return [
        Tool(
            name="search_memory",
            description=(
                "Search memory entries across projects. Omit project to search all projects. "
                "The query is tokenized and matched by any term by default; pass match='all' "
                "to require every term, and quote a span to match the exact phrase. "
                "Tags are OR-matched too: passing ['ci','release'] returns entries with either tag. "
                "Filters narrow the result set; at most max_results entries are returned (default 50). "
                "Every result carries tags as a list and a description. "
                "Source entries are excluded unless entry_type='source' with no other filter."
            ),
            inputSchema={
                "type": "object",
                "properties": {
                    "project": {"type": "string"},
                    "entry_type": {"type": "string", "enum": valid_types},
                    "tags": {"type": "array", "items": {"type": "string"}},
                    "query": {"type": "string"},
                    "match": {
                        "type": "string",
                        "enum": ["any", "all"],
                        "default": "any",
                        "description": (
                            "any: any query term may hit (default); "
                            "all: every query term must hit."
                        ),
                    },
                    "max_results": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 200,
                        "default": 50,
                    },
                    "exclude_projects": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": (
                            "Exact match on full project keys; "
                            "org/repo does not nest under org."
                        ),
                    },
                },
            },
        ),
        Tool(
            name="list_tags",
            description=(
                "List vocabulary tags with usage counts. Query tokens OR-match "
                "(case-insensitive literal) over names, aliases and descriptions. "
                "Project/exclusion filters restrict to used tags; without them "
                "zero-count tags appear too. Ordered: exact match, count desc, name."
            ),
            inputSchema={
                "type": "object",
                "properties": {
                    "query": {"type": "string"},
                    "project": {"type": "string"},
                    "exclude_projects": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": (
                            "Exact match on full project keys; "
                            "org/repo does not nest under org."
                        ),
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 50,
                        "default": 20,
                    },
                },
            },
        ),
        Tool(
            name="update_memory_tags",
            description=(
                "Tags-only maintenance for one entry. Dry run by default: returns "
                "before/after tags plus a revision hash without writing. To apply, "
                "pass dry_run=false with the current expected_revision; tags are "
                "replaced explicitly while body, URL, title, identity and original "
                "dates are preserved."
            ),
            inputSchema={
                "type": "object",
                "required": ["entry_type", "id"],
                "properties": {
                    "project": {
                        "type": "string",
                        "description": "Required for memories/profiles; omit for sources.",
                    },
                    "entry_type": {"type": "string", "enum": valid_types},
                    "id": {"type": "string"},
                    "tags": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": (
                            "Required to apply (dry_run=false); "
                            "[] clears all tags. Omitted on a dry run."
                        ),
                    },
                    "dry_run": {"type": "boolean", "default": True},
                    "expected_revision": {"type": "string"},
                },
            },
        ),
        Tool(
            name="store_decision",
            description=(
                "Store a decision: an architectural or design choice that was made and why. "
                "Deduplicated by content hash, so re-storing the same text updates instead of "
                "duplicating."
            ),
            inputSchema={
                "type": "object",
                "required": ["project", "content"],
                "properties": {
                    "project": {"type": "string"},
                    "content": {
                        "type": "string",
                        "description": "One paragraph, no headings or bullet lists.",
                    },
                    "description": {
                        "type": "string",
                        "description": "One-sentence queryable summary; derived from content if omitted.",
                    },
                    "tags": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Lowercase-kebab tags, e.g. architecture/python/testing.",
                    },
                    "openspec_change_id": {"type": "string"},
                },
            },
        ),
        Tool(
            name="store_fact",
            description=(
                "Store a fact: a stable, verifiable statement about the project (version, "
                "constraint, path, endpoint). Deduplicated by content hash. Prefer one atomic "
                "fact per call over a bundle of several."
            ),
            inputSchema={
                "type": "object",
                "required": ["project", "content"],
                "properties": {
                    "project": {"type": "string"},
                    "content": {
                        "type": "string",
                        "description": "One paragraph, no headings or bullet lists.",
                    },
                    "description": {
                        "type": "string",
                        "description": "One-sentence queryable summary; derived from content if omitted.",
                    },
                    "tags": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Lowercase-kebab tags, e.g. architecture/python/testing.",
                    },
                    "confidence": {"type": "number", "minimum": 0.0, "maximum": 1.0},
                },
            },
        ),
        Tool(
            name="store_learning",
            description=(
                "Store a learning: a non-obvious lesson, debugging insight, or solution found — "
                "something that cost effort and would otherwise be rediscovered. Deduplicated by "
                "content hash."
            ),
            inputSchema={
                "type": "object",
                "required": ["project", "content"],
                "properties": {
                    "project": {"type": "string"},
                    "content": {
                        "type": "string",
                        "description": "One paragraph, no headings or bullet lists.",
                    },
                    "description": {
                        "type": "string",
                        "description": "One-sentence queryable summary; derived from content if omitted.",
                    },
                    "tags": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Lowercase-kebab tags, e.g. architecture/python/testing.",
                    },
                },
            },
        ),
        Tool(
            name="store_convention",
            description=(
                "Store a convention: an agreed style rule, naming pattern, or coding standard. "
                "Deduplicated by content hash."
            ),
            inputSchema={
                "type": "object",
                "required": ["project", "content"],
                "properties": {
                    "project": {"type": "string"},
                    "content": {
                        "type": "string",
                        "description": "One paragraph, no headings or bullet lists.",
                    },
                    "description": {
                        "type": "string",
                        "description": "One-sentence queryable summary; derived from content if omitted.",
                    },
                    "tags": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Lowercase-kebab tags, e.g. architecture/python/testing.",
                    },
                },
            },
        ),
        Tool(
            name="store_profile",
            description=(
                "Replace the tech profile for a project. One profile per project: the content "
                "overwrites the previous one, it does not append. Pass the complete profile text."
            ),
            inputSchema={
                "type": "object",
                "required": ["project", "content"],
                "properties": {
                    "project": {"type": "string"},
                    "content": {
                        "type": "string",
                        "description": "The full profile — replaces the stored one.",
                    },
                    "tags": {"type": "array", "items": {"type": "string"}},
                },
            },
        ),
        Tool(
            name="store_source",
            description=(
                "Store an external source reference (article, transcript, PDF, video, link) under "
                "raw/. Immutable: a later store with the same URL returns the existing entry, and "
                "reusing a title slug with different content is rejected."
            ),
            inputSchema={
                "type": "object",
                "required": ["url", "title", "description", "source_kind"],
                "properties": {
                    "url": {"type": "string"},
                    "title": {"type": "string"},
                    "description": {"type": "string"},
                    "source_kind": {
                        "type": "string",
                        "enum": ["article", "transcript", "pdf", "video", "link", "other"],
                    },
                    "tags": {"type": "array", "items": {"type": "string"}},
                    "content": {"type": "string"},
                    "supersedes": {"type": "string"},
                },
            },
        ),
        Tool(
            name="export_memories",
            description=(
                "Export every stored entry for one project, newest first, with no result limit. "
                "Includes the DB profile. "
                "Use for a full project dump, not for lookups — search_memory is cheaper."
            ),
            inputSchema={
                "type": "object",
                "required": ["project"],
                "properties": {
                    "project": {"type": "string"},
                    "entry_type": {"type": "string", "enum": valid_types},
                },
            },
        ),
        Tool(
            name="get_profile",
            description=(
                "Retrieve the stored tech profile for a project. Returns profile entries by "
                "default; pass entry_type to query another type instead (then it is a "
                "most-recent-first lookup capped at 10)."
            ),
            inputSchema={
                "type": "object",
                "required": ["project"],
                "properties": {
                    "project": {"type": "string"},
                    "entry_type": {"type": "string", "enum": valid_types},
                },
            },
        ),
        Tool(
            name="ping",
            description="Health check — returns ok and current timestamp",
            inputSchema={"type": "object", "properties": {}},
        ),
    ]


# ── MCP server factory (mcp 1.26.0 keyword-arg API) ───────────────────────


def create_app(store: MemoryStore | MemoryRouter) -> Server:
    """Create and return a configured MCP server instance.

    Uses the keyword-argument API of `mcp.server.Server` (>= 1.0). The handlers
    run synchronously (the underlying MCP layer awaits them in an executor).
    """
    tool_defs = _tool_definitions(store.valid_types if isinstance(store, MemoryStore) else None)
    for tool in tool_defs:
        if tool.name != "ping":
            tool.input_schema["properties"]["vault_id"] = {"type": "string", "description": "Explicit authorized vault; omitted selects the default. Never grants access."}
        if tool.name.startswith("store_") or tool.name == "update_memory_tags":
            tool.input_schema["properties"]["routing_conflict"] = {"type": "boolean", "description": "True blocks writing until the user confirms the destination."}
        if isinstance(store, MemoryRouter) and "entry_type" in tool.input_schema["properties"]:
            tool.input_schema["properties"]["entry_type"].pop("enum", None)
    tool_defs.append(Tool(
        name="get_context",
        description="Recall compact project context in ONE call (max 12,000 characters). Omit query for workspace-only context. Supply query only when the user requests thematic or cross-project exploration; searches only authorized vaults. Does not verify Git/code freshness.",
        inputSchema={"type": "object", "properties": {
            "project": {"type": "string", "description": "Defaults to the bound workspace project; required in legacy mode."},
            "query": {"type": "string"},
        }},
    ))
    for tool in tool_defs:
        properties = tool.input_schema["properties"]
        required = tool.input_schema.get("required", [])
        for key, schema in list(properties.items()):
            if key not in required:
                properties[key] = {"anyOf": [schema, {"type": "null"}],
                                   "description": "Omit or pass null to use the default. " + schema.get("description", "")}
        if tool.name in ("get_context", "get_profile", "search_memory", "list_tags", "export_memories", "ping"):
            tool.annotations = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
    handlers = {
        "search_memory": handle_search_memory,
        "list_tags": handle_list_tags,
        "update_memory_tags": handle_update_memory_tags,
        "store_decision": handle_store_decision,
        "store_fact": handle_store_fact,
        "store_learning": handle_store_learning,
        "store_convention": handle_store_convention,
        "store_profile": handle_store_profile,
        "store_source": handle_store_source,
        "export_memories": handle_export_memories,
        "get_profile": handle_get_profile,
        "ping": handle_ping,
    }

    async def on_list_tools(
        ctx: ServerRequestContext, params: PaginatedRequestParams | None
    ) -> ListToolsResult:
        return ListToolsResult(tools=tool_defs)

    async def on_call_tool(
        ctx: ServerRequestContext, params: CallToolRequestParams
    ) -> CallToolResult:
        name = params.name
        arguments: dict[str, Any] = dict(params.arguments or {})
        if name not in handlers and name != "get_context":
            raise ValueError(f"Unknown tool: {name}")
        definition = next(tool for tool in tool_defs if tool.name == name)
        optional = set(definition.input_schema["properties"]) - set(definition.input_schema.get("required", []))
        arguments = {key: value for key, value in arguments.items() if value is not None or key not in optional}
        started = time.perf_counter()
        target = store if isinstance(store, MemoryStore) else None
        try:
            write = name.startswith("store_") or name == "update_memory_tags"
            if write and arguments.get("routing_conflict"):
                raise RoutingError("routing_conflict", "Ask the user to confirm the destination before writing.")
            if isinstance(store, MemoryRouter) and any(key in arguments for key in ("workspace", "memory_path", "config_path")):
                raise RoutingError("permission_denied", "Connection identity cannot be changed by tool arguments.")
            if name == "get_context":
                text = json.dumps(context_packet(store, arguments), ensure_ascii=False)
                if isinstance(store, MemoryRouter):
                    target = store.resolve()[1]
            elif name == "ping":
                text = handle_ping(target, arguments)
            else:
                if isinstance(store, MemoryRouter):
                    vault_id, target = store.resolve(arguments.get("vault_id"), write=write)
                    arguments["vault_id"] = vault_id
                    if name.startswith("store_") and name != "store_source":
                        arguments.setdefault("project", store.require_binding()["project"])
                elif "vault_id" in arguments:
                    raise RoutingError("vault_unavailable", "Vault selection requires router mode.")
                text = handlers[name](target, arguments)
        except RoutingError as error:
            return CallToolResult(content=[TextContent(type="text", text=json.dumps({"code": error.code, "message": str(error)}))], isError=True)
        except ValueError:
            return CallToolResult(content=[TextContent(type="text", text=json.dumps({
                "code": "invalid_arguments", "message": "Invalid tool arguments; omit unused optional parameters or pass null, not empty-string placeholders."
            }))], isError=True)
        if target is not None:
            _log_tool_call(name, arguments, path=target.storage_path / "tool-calls.log",
                           elapsed_ms=round((time.perf_counter() - started) * 1000, 3), response_chars=len(text))
        return CallToolResult(
            content=[TextContent(type="text", text=text)],
            isError=False,
        )

    return Server(
        "memory-server",
        on_list_tools=on_list_tools,
        on_call_tool=on_call_tool,
    )


# ── Entry point for `memory-server` console script ──────────────────────────


async def run() -> None:
    """Validate storage, build store, start stdio MCP server."""
    from cli import get_memory_path, validate_storage_path

    store = router_from_env()
    if store is None:
        memory_path = get_memory_path()
        validate_storage_path(str(memory_path))
        store = MemoryStore(storage_path=memory_path)
        store.initialize()
    app = create_app(store)
    try:
        async with stdio_server() as (r, w):
            await app.run(r, w, app.create_initialization_options())
    finally:
        if isinstance(store, MemoryRouter):
            store.close()
        else:
            store.db.close()


def main() -> None:
    import asyncio

    asyncio.run(run())


if __name__ == "__main__":
    main()
