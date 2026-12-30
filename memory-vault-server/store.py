"""Memory storage layer: SQLite (WAL + FTS5) backed by OKF Markdown files.

The Markdown files under `memory-vault/projects/<project>/<type>/` are the
source of truth. SQLite is a derived search index that can be rebuilt from
the Markdown at any time via `scripts/rebuild_index.py`.
"""

from __future__ import annotations

import hashlib
import json
import os
import re as _re
import sqlite3
import stat as _stat
import uuid
from collections import Counter
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path

from cli import get_memory_path
from registry import build_type_maps, load_type_registry, validate_directory_segment
from tags import (
    VOCAB_FILENAME,
    VocabularyError,
    _canonical_map,
    atomic_write_text,
    load_vocabulary,
    normalize_tags,
    save_vocabulary,
    split_valid,
    stable_union,
    vault_write_lock,
)

def _maps_for_root(root: Path) -> dict:
    return build_type_maps(load_type_registry(root))


def __getattr__(name: str):
    names = {
        "VALID_TYPES": "valid_types", "_TYPE_DIR_MAP": "type_dir_map",
        "_TYPE_LABEL_MAP": "type_label_map", "_DIR_TO_SINGULAR": "dir_to_singular",
        "_type_order": "type_order", "_extraction_types": "extraction_types",
    }
    if name in names:
        return _maps_for_root(get_memory_path())[names[name]]
    raise AttributeError(name)


# Valid source_kind values for Source entries (per raw-source spec)
SOURCE_KINDS = frozenset({"article", "transcript", "pdf", "video", "link", "other"})


class SourceImmutableError(Exception):
    """Raised when attempting to modify an existing Source entry."""


def validate_project_key(project: object) -> str:
    """Return a canonical vault project key or raise ValueError.

    Keys are vault-relative paths below ``projects/`` using ``/`` separators
    only. Already-safe single segments are kept verbatim (unicode, internal
    spaces and dots are legal); no trimming/case-folding/Unicode normalization
    happens. Rejected: non-strings, empty strings, leading/trailing spaces,
    absolute paths, Windows drive prefixes, backslashes, empty segments
    (``a//b``, trailing ``/``), ``.``/``..`` segments, and NUL/CR/LF control
    characters that would corrupt frontmatter or path handling.
    """
    return "/".join(_validated_relpath_parts(project))


def contained_path(root: Path, *parts: str) -> Path:
    """Resolve ``root.joinpath(*parts)`` while refusing escapes and symlinks.

    ``root`` is a trusted vault directory; it is resolved once (symlinks in the
    vault configuration's own path are trusted). Every part must be one
    already-safe path segment (no separators, empty, ``.`` or ``..``, NUL/CR/LF,
    drive prefix or leading slash). Each existing component down to the target
    is checked with ``lstat`` (no symlink anywhere below the vault root); every
    non-final component must be a directory, and an existing leaf must be a
    regular file or directory. Missing components are fine — the returned path
    is ``resolved_root / parts`` and still inside the vault. Directories are
    never created here. Callers should re-run this after creating directories,
    since nothing prevents a concurrent filesystem change between check and
    write.
    """
    try:
        resolved_root = Path(root).resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise ValueError(f"untrusted vault root {root!s}: {exc}") from exc
    cleaned = [validate_directory_segment(part, label="path segment") for part in parts]
    current = resolved_root
    for index, part in enumerate(cleaned):
        current = current / part
        try:
            st = os.lstat(current)
        except FileNotFoundError:
            # Rest of the path is missing too: lexical join under the trusted
            # resolved root, no symlink can exist in the missing suffix.
            return resolved_root.joinpath(*cleaned)
        except OSError as exc:
            raise ValueError(f"cannot inspect {current}: {exc}") from exc
        if _stat.S_ISLNK(st.st_mode):
            raise ValueError(f"symlink not allowed inside vault path: {current}")
        is_last = index == len(cleaned) - 1
        if is_last:
            if not (_stat.S_ISREG(st.st_mode) or _stat.S_ISDIR(st.st_mode)):
                raise ValueError(
                    f"existing target is not a regular file or directory: {current}"
                )
        elif not _stat.S_ISDIR(st.st_mode):
            raise ValueError(
                f"path component is not a directory: {current}"
            )
    return resolved_root.joinpath(*cleaned)


def _ensure_contained_dirs(root: Path, *parts: str) -> Path:
    path = contained_path(root, *parts)
    path.mkdir(parents=True, exist_ok=True)
    return contained_path(root, *parts)


def _require_regular_file(path: Path, label: str) -> None:
    """Require an existing regular file; missing paths are left to callers."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    except OSError as exc:
        raise ValueError(f"cannot inspect {label}: {exc}") from exc
    if _stat.S_ISLNK(st.st_mode) or not _stat.S_ISREG(st.st_mode):
        raise ValueError(f"{label} is not a regular file: {path}")


def _preflight_project_index(memory_path: Path, project: str, type_order=None) -> Path:
    proj_rel = ("projects", *validate_project_key(project).split("/"))
    final = contained_path(memory_path, *proj_rel, "index.md")
    _require_regular_file(final, "project index")
    for name in (type_order if type_order is not None else _maps_for_root(memory_path)["type_order"]):
        path = contained_path(memory_path, *proj_rel, name)
        if path.exists() and not path.is_dir():
            raise ValueError(f"not a type directory: {path}")
    return final


def _safe_vault_relative_path(root: Path, md: Path) -> str:
    """Return ``md`` as a contained vault-relative POSIX path (strict)."""
    resolved_root = Path(root).resolve(strict=True)
    candidate = Path(md)
    if not candidate.is_absolute():
        candidate = resolved_root / candidate
    try:
        rel = candidate.relative_to(resolved_root)
    except ValueError as exc:
        raise ValueError(
            f"path escapes the vault root: {md}"
        ) from exc
    if not rel.parts:
        raise ValueError("path must not be the vault root itself")
    rel_parts = rel.parts
    # Re-run the strict component chain on the existing parts; a missing tail
    # is allowed for paths not written yet.
    contained_path(resolved_root, *rel_parts)
    return rel.as_posix()


def file_relpath_for(vault: Path, md_path: Path | str) -> str:
    """Vault-relative POSIX path for an entry file (``projects/...`` or ``raw/...``).

    Pure path math over the filesystem state: rejects absolute targets outside
    the vault, ``..`` traversal and any symlinked component (including a
    symlinked ``projects``/``raw`` root or leaf). Missing files are allowed so
    callers may compute the mapping before/after the write.
    """
    return _safe_vault_relative_path(Path(vault), Path(md_path))


def entry_file_relpath(conn: sqlite3.Connection, entry_id: str) -> str | None:
    """Read the recorded vault-relative file for ``entry_id`` (or None)."""
    row = conn.execute(
        "SELECT relpath FROM entry_files WHERE entry_id = ?", (entry_id,)
    ).fetchone()
    return row[0] if row is not None else None


def _validated_relpath_parts(relpath: object) -> tuple[str, ...]:
    if not isinstance(relpath, str) or not relpath:
        raise ValueError("invalid entry relpath: must be a non-empty string")
    return tuple(validate_directory_segment(part, label="path segment") for part in relpath.split("/"))


def set_entry_file(
    conn: sqlite3.Connection, entry_id: str, relpath: str | None
) -> None:
    """Set/upsert or delete the entry_files row for ``entry_id`` (no commit).

    The caller owns the transaction. Assigning a relpath already owned by a
    different entry raises ``sqlite3.IntegrityError`` (UNIQUE), fail-closed.
    """
    if relpath is None:
        conn.execute("DELETE FROM entry_files WHERE entry_id = ?", (entry_id,))
        return
    _validated_relpath_parts(relpath)
    conn.execute(
        "INSERT INTO entry_files (entry_id, relpath) VALUES (?, ?) "
        "ON CONFLICT(entry_id) DO UPDATE SET relpath = excluded.relpath",
        (entry_id, relpath),
    )


def _slug(text: str, max_len: int = 50) -> str:
    s = _re.sub(r"[^a-z0-9]+", "-", text.lower()[:max_len])
    return s.strip("-") or "entry"


def _first_non_heading_line(content: str) -> str:
    """Return the first line of `content` that is not a Markdown heading.

    Used to derive a one-sentence `description` when the caller did not provide
    one. Returns empty string if every line is a heading.
    """
    for line in content.splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("#"):
            continue
        return s[:200]
    return ""


def _parse_frontmatter(lines: list[str]) -> tuple[dict, int] | None:
    """Tiny YAML frontmatter parser for OKF-style blocks.

    Handles flat `key: value` pairs, inline arrays `[a, b, c]`, and quoted
    strings. Return the fields and the closing line, or None if invalid.
    """
    if not lines or lines[0].rstrip() != "---":
        return None
    for end in range(1, len(lines)):
        if lines[end].rstrip() == "---":
            break
    else:
        return None

    fm: dict = {}
    for raw in lines[1:end]:
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        key, sep, value = stripped.partition(":")
        if not sep:
            return None
        fm[key.strip()] = _parse_value(value.strip())
    return fm, end


def _parse_value(raw: str):
    if not raw:
        return ""
    if raw.startswith("[") and raw.endswith("]"):
        inner = raw[1:-1].strip()
        if not inner:
            return []
        return [item.strip().strip('"').strip("'") for item in inner.split(",")]
    if (raw.startswith('"') and raw.endswith('"')) or (
        raw.startswith("'") and raw.endswith("'")
    ):
        return raw[1:-1]
    if _re.fullmatch(r"-?\d+(\.\d+)?", raw):
        return float(raw) if "." in raw else int(raw)
    return raw


def _write_okf_file(
    memory_path: Path,
    project: str | None,
    entry_type: str,  # plural dir name: decisions | facts | learnings | conventions | raw
    content: str,
    description: str,
    tags: list[str] | None = None,
    resource: str | None = None,
    openspec_change_id: str | None = None,
    confidence: float | None = None,
    timestamp: str | None = None,
    title: str | None = None,
    extra_fields: dict[str, str] | None = None,
    type_labels: dict[str, str] | None = None,
) -> Path:
    """Write an OKF Markdown file and return its path.

    Slug collisions get a numeric suffix so distinct content with the same
    first-line slug is not silently overwritten. When `project` is None the
    file lands in `memory_path/raw/` (Source entries); `extra_fields` are
    appended to the frontmatter after the standard fields.
    """
    ts = timestamp or datetime.now(timezone.utc).isoformat(timespec="seconds")
    date = ts[:10]
    title = title or content.split("\n")[0][:80].strip() or description[:80]
    slug = _slug(title)

    if entry_type in ("facts", "raw"):
        base_filename = f"{slug}.md"
    else:
        base_filename = f"{date}-{slug}.md"

    if project is None:
        dir_parts = ("raw",)
    else:
        canonical_project = validate_project_key(project)
        dir_parts = ("projects", *canonical_project.split("/"), entry_type)
    okf_path = contained_path(memory_path, *dir_parts, base_filename)
    if okf_path.exists():
        # Disambiguate by appending -2, -3, ...
        stem = okf_path.stem
        suffix_n = 2
        while True:
            candidate = contained_path(
                memory_path, *dir_parts, f"{stem}-{suffix_n}.md"
            )
            if not candidate.exists():
                okf_path = candidate
                break
            suffix_n += 1

    type_label = (type_labels if type_labels is not None else _maps_for_root(memory_path)["type_label_map"]).get(entry_type, entry_type[:-1].capitalize())

    # OKF v0.1 frontmatter field order: type, title, description, resource,
    # tags, timestamp. Custom fields (project, openspec_change_id, confidence,
    # extra_fields) are appended after.
    frontmatter_lines = [
        "---",
        f"type: {type_label}",
        f"title: {title}",
        f"description: {description}",
    ]
    if resource:
        frontmatter_lines.append(f"resource: {resource}")
    frontmatter_lines.append(f"tags: {json.dumps(tags or [])}")
    frontmatter_lines.append(f"timestamp: {ts}")
    if project is not None:
        frontmatter_lines.append(f"project: {project}")
    if openspec_change_id:
        frontmatter_lines.append(f"openspec_change_id: {openspec_change_id}")
    # Confidence is a fact-only field: `templates/fact.md` is the only OKF template
    # that declares it, and `store_fact` is the only tool whose schema exposes it.
    if confidence is not None and entry_type == "facts":
        frontmatter_lines.append(f"confidence: {confidence}")
    for key, value in (extra_fields or {}).items():
        frontmatter_lines.append(f"{key}: {value}")
    frontmatter_lines.append("---")
    frontmatter_lines.append("")
    frontmatter_lines.append(content)

    _ensure_contained_dirs(memory_path, *dir_parts)
    _require_regular_file(contained_path(memory_path, *dir_parts, okf_path.name), "entry Markdown")
    atomic_write_text(okf_path, "\n".join(frontmatter_lines))
    return okf_path


def _replace_frontmatter_tags(text: str, tags: list[str], *, updated_at: str | None = None) -> str:
    """Swap the ``tags:`` frontmatter line, preserving body and all metadata."""
    lines = text.split("\n")
    if not lines or lines[0].rstrip() != "---":
        raise RuntimeError("entry file lost its frontmatter block")
    end = next(
        (i for i in range(1, len(lines)) if lines[i].rstrip() == "---"), None
    )
    if end is None:
        raise RuntimeError("entry file has unterminated frontmatter block")
    new_line = f"tags: {json.dumps(tags)}"
    for i in range(1, end):
        if lines[i].partition(":")[0].strip() == "tags":
            lines[i] = new_line
            break
    else:
        lines.insert(end, new_line)
    if updated_at is not None:
        updated_line = f"updated_at: {json.dumps(updated_at)}"
        closing = next(index for index in range(1, len(lines)) if lines[index].rstrip() == "---")
        for index in range(1, closing):
            if lines[index].partition(":")[0].strip() == "updated_at":
                lines[index] = updated_line
                break
        else:
            lines.insert(closing, updated_line)
    return "\n".join(lines)


def _parse_okf_file_uncached(path: str, labels=None) -> dict | None:
    """Parse an OKF Markdown file. Returns an entry dict or None on failure."""
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except Exception:
        return None

    lines = text.splitlines()
    parsed = _parse_frontmatter(lines)
    if parsed is None:
        return None
    fm, end = parsed

    entry_type = dict(labels or _label_pairs(_maps_for_root(get_memory_path()))).get(str(fm.get("type", "")))
    if not entry_type:
        return None

    tags_raw = fm.get("tags", "[]")
    if isinstance(tags_raw, list):
        tags = tags_raw
    elif isinstance(tags_raw, str):
        try:
            tags = json.loads(tags_raw)
        except (json.JSONDecodeError, TypeError):
            tags = []
    else:
        tags = []

    confidence = 1.0
    if "confidence" in fm:
        try:
            confidence = float(fm["confidence"])
        except (TypeError, ValueError):
            pass

    content = "\n".join(lines[end + 1:]).strip()
    ts = str(fm.get("timestamp", ""))
    file_path = Path(path)
    project = fm.get("project")
    if "project" not in fm:
        parts = file_path.parts
        project = parts[-3] if len(parts) >= 3 else ""

    return {
        "id": str(fm.get("id", file_path.stem)) if entry_type == "profile" else file_path.stem,
        "entry_type": entry_type,
        "project": str(project),
        "content": content,
        "description": str(fm.get("description", "")),
        "tags": json.dumps(tags),
        "confidence": confidence,
        "openspec_change_id": fm.get("openspec_change_id") or None,
        "source_url": fm.get("source_url") or None,
        "source_kind": fm.get("source_kind") or None,
        "created_at": str(fm.get("created_at", ts)) if entry_type == "profile" else ts,
        "updated_at": str(fm.get("updated_at", ts)) if entry_type == "profile" else ts,
    }


@lru_cache(maxsize=50000)
def _parse_okf_file_cached(
    path_str: str,
    dev: int,
    ino: int,
    ctime_ns: int,
    mtime_ns: int,
    size: int,
    mode: int,
    labels: frozenset,
) -> dict | None:
    return _parse_okf_file_uncached(path_str, labels)


def _parse_okf_file(path: str | Path, labels=None) -> dict | None:
    """Cache-fronted OKF parse keyed by identity + metadata of the file.

    The Markdown scan path re-parses the same files on every retrieval; this
    keeps the parse cached until the file changes on disk (any writer, any
    process — the mtime check makes hand-edits visible exactly as before).
    ``dev``/``ino``/``ctime_ns``/``mode`` cover same-size, same-mtime
    replacements (``os.replace`` changes the inode and ctime; ``utime``
    changes ctime). One ``lstat`` per parse; symlinks are refused (they are
    never followed by the cache).
    Returns a fresh shallow copy so callers may mutate the result (e.g.
    ``entry["project"] = key``) without corrupting the cache. The entry dict
    is flat (scalar values), so a shallow copy is sufficient.
    """
    path_str = os.fspath(path)
    try:
        st = os.lstat(path_str)
    except OSError:
        return None
    if _stat.S_ISLNK(st.st_mode) or not _stat.S_ISREG(st.st_mode):
        return None
    entry = _parse_okf_file_cached(
        path_str,
        st.st_dev,
        st.st_ino,
        st.st_ctime_ns,
        st.st_mtime_ns,
        st.st_size,
        st.st_mode,
        labels or _label_pairs(_maps_for_root(get_memory_path())),
    )
    return dict(entry) if entry is not None else None


def _fts_terms(query: str) -> list[str]:
    """Split a user query into FTS5 query terms.

    Quoted spans become phrase matches (``"a b"``) and are passed through
    intact; every other bare word is emitted as a quoted literal so FTS5
    boolean operators never leak through.
    """
    terms: list[str] = []
    for quoted, bare in _re.findall(r'"([^"]*)"|(\S+)', query):
        token = quoted.strip() if quoted.strip() else bare.replace('"', "")
        if token:
            terms.append(f'"{token}"')
    return terms


def _tags_list(raw: str | list | None) -> list[str]:
    """Decode a stored tags JSON blob (or list) into a plain string list."""
    if isinstance(raw, list):
        return [str(t) for t in raw]
    if not raw:
        return []
    try:
        decoded = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return []
    if isinstance(decoded, list):
        return [str(t) for t in decoded]
    return []


def _project_excluded(proj: str, exclude: list[str] | tuple[str, ...] | None) -> bool:
    """Exclusions are exact full project keys: parent keys never nest."""
    return proj in (exclude or [])


def _label_pairs(maps: dict) -> frozenset:
    return frozenset((label, maps["dir_to_singular"][directory])
                     for directory, label in maps["type_label_map"].items())


class MemoryStore:
    """SQLite + OKF Markdown dual storage. Markdown is source of truth."""

    def __init__(self, storage_path: Path):
        self.storage_path = Path(storage_path)
        self._db: sqlite3.Connection | None = None
        self._identity_cache: dict[tuple, str] = {}
        self._identity_version: tuple | None = None

    def _load_registry(self) -> None:
        self.registry = _maps_for_root(self.storage_path)
        self.valid_types = self.registry["valid_types"]
        self.type_dirs = self.registry["type_dir_map"]
        self.type_labels = self.registry["type_label_map"]
        self.type_order = self.registry["type_order"]
        self.labels = _label_pairs(self.registry)

    def _parse_okf_file(self, path: str | Path) -> dict | None:
        return _parse_okf_file(path, self.labels)

    # ── tag authority (vocabulary lives at the vault root) ───────────────

    def _normalize_for_store(
        self, tags: list[str] | None
    ) -> tuple[list[str], list[str]]:
        """Normalize incoming tags, persist valid new ones. Hold the lock."""
        _require_regular_file(self.storage_path / VOCAB_FILENAME, "tag vocabulary")
        vocab = load_vocabulary(self.storage_path)
        canonical, new_tags = normalize_tags(tags, vocab, register=True)
        if new_tags:
            save_vocabulary(self.storage_path, vocab)
        return canonical, new_tags

    def _vocab_readonly(self) -> dict:
        """Query-side vocabulary, cached by file identity + metadata.

        ``normalize_tags(..., register=False)`` and ``list_tags`` only read
        the vocabulary, so the parsed dict is safe to share here. Registering
        code must always load fresh, since it mutates the catalog. A corrupt
        vocabulary stays a hard error; only valid parses are cached.
        """
        try:
            st = (self.storage_path / VOCAB_FILENAME).lstat()
        except FileNotFoundError:
            return {"canonical": {}}
        if not _stat.S_ISREG(st.st_mode):
            raise VocabularyError("vocabulary is not a regular file")
        key = (st.st_dev, st.st_ino, st.st_ctime_ns, st.st_mtime_ns, st.st_size)
        cached = getattr(self, "_vocab_cache", None)
        if cached is not None and cached[0] == key:
            return cached[1]
        vocab = load_vocabulary(self.storage_path)
        self._vocab_cache = (key, vocab)
        return vocab

    def _normalize_for_query(
        self, tags: list[str] | None
    ) -> tuple[list[str], list[str]]:
        """Normalize filter tags (alias -> canonical). Never writes."""
        return normalize_tags(tags, self._vocab_readonly(), register=False)

    def _type_dir(self, entry_type: str) -> str:
        return self.type_dirs[entry_type]

    def _entry_files(self, project: str, entry_type: str) -> list[Path]:
        """Markdown files for one project/type (nested keys like a/b work)."""
        try:
            canonical_project = validate_project_key(project)
            type_dir = self._type_dir(entry_type)
            type_path = contained_path(
                self.storage_path, "projects", *canonical_project.split("/"), type_dir
            )
        except (KeyError, ValueError):
            return []
        try:
            entries = list(os.scandir(type_path))
        except OSError:
            return []
        files: list[Path] = []
        for entry in entries:
            try:
                if not entry.is_file(follow_symlinks=False):
                    continue
            except OSError:
                continue
            if entry.name.endswith(".md") and entry.name != "index.md":
                files.append(type_path / entry.name)
        return sorted(files)

    @property
    def db(self) -> sqlite3.Connection:
        assert self._db is not None, "MemoryStore.initialize() must be called first"
        return self._db

    def _check_storage_files(self) -> None:
        for name in ("memory.db", "memory.db-wal", "memory.db-shm", "memory.db-journal", "type-registry.yaml", VOCAB_FILENAME):
            _require_regular_file(self.storage_path / name, name)

    def initialize(self) -> None:
        """Open DB, set WAL, create tables + FTS5, validate integrity."""
        self.storage_path.mkdir(parents=True, exist_ok=True)
        self.storage_path = self.storage_path.resolve(strict=True)
        self._check_storage_files()
        self._load_registry()
        _ensure_contained_dirs(self.storage_path, "projects")

        db_path = self.storage_path / "memory.db"
        if db_path.exists() and db_path.stat().st_size > 0:
            try:
                test_conn = sqlite3.connect(str(db_path), timeout=30)
                try:
                    row = test_conn.execute("PRAGMA integrity_check").fetchone()
                finally:
                    test_conn.close()
                if row[0].lower() != "ok":
                    raise RuntimeError(f"integrity check failed: {row[0]}")
            except sqlite3.DatabaseError as e:
                raise RuntimeError(f"corrupt database: {e}") from e

        self._db = sqlite3.connect(str(db_path), timeout=30)
        self._db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.executescript(
            """
            CREATE TABLE IF NOT EXISTS entries (
                id TEXT PRIMARY KEY,
                entry_type TEXT NOT NULL,
                project TEXT NOT NULL,
                content TEXT NOT NULL,
                tags TEXT NOT NULL DEFAULT '[]',
                confidence REAL NOT NULL DEFAULT 1.0,
                openspec_change_id TEXT,
                dedup_key TEXT UNIQUE NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_project ON entries(project);
            CREATE INDEX IF NOT EXISTS idx_entry_type ON entries(entry_type);
            CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
                content, tags, content=entries, content_rowid=rowid
            );
            CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
                INSERT INTO entries_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
            END;
            CREATE TRIGGER IF NOT EXISTS entries_au AFTER UPDATE ON entries BEGIN
                INSERT INTO entries_fts(entries_fts, rowid, content, tags) VALUES ('delete', old.rowid, old.content, old.tags);
                INSERT INTO entries_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
            END;
            CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
                INSERT INTO entries_fts(entries_fts, rowid, content, tags) VALUES ('delete', old.rowid, old.content, old.tags);
            END;
            CREATE TABLE IF NOT EXISTS entry_files (
                entry_id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
                relpath TEXT NOT NULL UNIQUE
            );
        """
        )
        # The UNIQUE index is on dedup_key (enforced by the column constraint).
        self.db.commit()

    def _make_dedup_key(self, entry_type: str, project: str, content: str) -> str:
        # Full-content hash per memory-store spec. No truncation.
        key_str = f"{project}:{entry_type}:{content.strip().lower()}"
        return hashlib.sha256(key_str.encode()).hexdigest()

    def upsert_entry(
        self,
        entry_type: str,
        project: str,
        content: str,
        tags: list[str] | None = None,
        confidence: float = 1.0,
        openspec_change_id: str | None = None,
        min_confidence: float = 0.0,
        description: str | None = None,
        resource: str | None = None,
    ) -> dict:
        """Insert or update an entry. Returns dict with 'created'/'updated' flags.

        Primary storage: OKF Markdown files under projects/<project>/<type>/.
        Secondary index: SQLite entries table (kept in sync).

        Tags go through the vocabulary authority: incoming tags are validated
        (invalid -> error), aliases resolve to canonical, valid new tags are
        registered. Re-storing existing content unions stored + incoming tags
        (``[]``/``None`` never deletes) and rewrites the Markdown frontmatter
        so both layers agree. The response carries final ``tags``,
        ``new_tags`` and any preserved ``invalid_existing`` tags.
        """
        if entry_type not in self.valid_types or entry_type in ("profile", "source"):
            raise ValueError(
                f"invalid entry_type: {entry_type!r}. "
                f"Must be one of {self.valid_types - {'profile', 'source'}}"
            )
        if not content or not content.strip():
            raise ValueError("content must not be empty")
        project = validate_project_key(project)
        if not (0.0 <= confidence <= 1.0):
            raise ValueError(f"confidence must be between 0.0 and 1.0, got {confidence}")
        if confidence < min_confidence:
            raise ValueError(f"confidence {confidence} is below minimum {min_confidence}")

        # Derive description from content when not provided.
        if not description or not description.strip():
            description = _first_non_heading_line(content) or content[:120]
        description = description.strip()

        dedup_key = self._make_dedup_key(entry_type, project, content)
        now = datetime.now(timezone.utc).isoformat()
        vocab_file = self.storage_path / VOCAB_FILENAME
        created_files: list[Path] = []
        replaced_files: list[tuple[Path, str]] = []
        committed = False

        with vault_write_lock(self.storage_path):
            self._check_storage_files()
            _preflight_project_index(self.storage_path, project, self.type_order)
            existing = self.db.execute(
                "SELECT * FROM entries WHERE dedup_key = ?", (dedup_key,)
            ).fetchone()
            target = self._resolve_entry_file(
                project, entry_type, dedup_key, existing["content"], entry_id=existing["id"],
            ) if existing else None
            # Backup the vocabulary under the lock so a concurrent writer's
            # newer vocab is never clobbered by our rollback.
            vocab_backup = (
                vocab_file.read_text(encoding="utf-8") if vocab_file.exists() else None
            )
            vocab_written = False
            vocab = load_vocabulary(self.storage_path)
            canonical, new_tags = normalize_tags(tags, vocab, register=True)
            try:

                if existing:
                    stored = _tags_list(existing["tags"])
                    valid_hist, invalid_hist = split_valid(stored)
                    exist_canon, exist_new = normalize_tags(
                        valid_hist, vocab, register=True
                    )
                    base = stable_union(exist_canon, [])
                    for old in invalid_hist:
                        if old not in base:
                            base.append(old)
                    final_tags = stable_union(base, canonical)
                    all_new = stable_union(exist_new, new_tags)

                    assert target is not None
                    original = target.read_text(encoding="utf-8")
                    patched = _replace_frontmatter_tags(original, final_tags)
                    atomic_write_text(target, patched)
                    replaced_files.append((target, original))
                    if all_new:
                        save_vocabulary(self.storage_path, vocab)
                        vocab_written = True
                    set_entry_file(self.db, existing["id"], file_relpath_for(self.storage_path, target))

                    self.db.execute(
                        """UPDATE entries
                           SET content = ?, tags = ?, confidence = ?,
                               openspec_change_id = ?, updated_at = ?
                           WHERE dedup_key = ?""",
                        (
                            existing["content"],
                            json.dumps(final_tags),
                            confidence,
                            openspec_change_id,
                            now,
                            dedup_key,
                        ),
                    )
                    self.db.commit()
                    committed = True
                    row = self.db.execute(
                        "SELECT * FROM entries WHERE dedup_key = ?", (dedup_key,)
                    ).fetchone()
                    result = dict(row)
                    result["created"] = False
                    result["updated"] = True
                    result["tags"] = final_tags
                    result["new_tags"] = all_new
                    result["invalid_existing"] = invalid_hist
                    self._regenerate_project_index(project)
                    return result
                else:
                    # 2. Write OKF file (primary storage) only for new entries
                    okf_type = self.type_dirs[entry_type]
                    okf_path = _write_okf_file(
                        memory_path=self.storage_path,
                        type_labels=self.type_labels,
                        project=project,
                        entry_type=okf_type,
                        content=content,
                        description=description,
                        tags=canonical,
                        resource=resource,
                        openspec_change_id=openspec_change_id,
                        confidence=confidence if entry_type in ("fact", "convention") else None,
                        timestamp=now,
                    )
                    created_files.append(okf_path)
                    if new_tags:
                        save_vocabulary(self.storage_path, vocab)
                        vocab_written = True

                    entry_id = str(uuid.uuid4())
                    relpath = file_relpath_for(self.storage_path, okf_path)
                    self._insert_row(
                        entry_id,
                        entry_type,
                        project,
                        content,
                        json.dumps(canonical),
                        confidence,
                        openspec_change_id,
                        dedup_key,
                        now,
                        now,
                        relpath=relpath,
                    )
                    committed = True  # _insert_row commits
                    row = self.db.execute(
                        "SELECT * FROM entries WHERE id = ?", (entry_id,)
                    ).fetchone()
                    result = dict(row)
                    result["created"] = True
                    result["updated"] = False
                    result["tags"] = canonical
                    result["new_tags"] = new_tags
                    result["invalid_existing"] = []
                    self._regenerate_project_index(project)
                    return result
            except BaseException:
                # Ordinary rollback: DB, new files, replaced files, vocabulary.
                # Once the DB is committed the files/vocab must NOT be rolled
                # back — the row would survive while its .md got deleted.
                if committed:
                    raise
                try:
                    self.db.rollback()
                except Exception:
                    pass
                for path in created_files:
                    try:
                        path.unlink()
                    except OSError:
                        pass
                for path, original in replaced_files:
                    try:
                        atomic_write_text(path, original)
                    except OSError:
                        pass
                if vocab_written:
                    if vocab_backup is None:
                        vocab_file.unlink(missing_ok=True)
                    else:
                        atomic_write_text(vocab_file, vocab_backup)
                raise

    def _resolve_entry_file(
        self,
        project: str,
        entry_type: str,
        dedup_key: str,
        content: str,
        entry_id: str | None = None,
    ) -> Path:
        """Find the single Markdown file holding this entry. Fail closed."""
        relpath = None
        if entry_id is not None:
            try:
                relpath = entry_file_relpath(self.db, entry_id)
            except sqlite3.OperationalError as exc:
                if "no such table: entry_files" in str(exc):
                    relpath = None
                else:
                    raise
        if relpath is not None:
            parts = _validated_relpath_parts(relpath)
            if project:
                expected_prefix = (
                    "projects",
                    *validate_project_key(project).split("/"),
                    self._type_dir(entry_type),
                )
                if (
                    len(parts) != len(expected_prefix) + 1
                    or parts[: len(expected_prefix)] != expected_prefix
                    or not parts[-1].endswith(".md")
                ):
                    raise RuntimeError(
                        f"entry file mapping for {project}/{entry_type} points "
                        f"outside its expected directory: {relpath!r}"
                    )
            target = contained_path(self.storage_path, *parts)
            parsed = self._parse_okf_file(target)
            if parsed is None:
                raise RuntimeError(
                    f"entry Markdown missing for {project}/{entry_type}: "
                    "index row exists but no file matches, refusing to sync"
                )
            if parsed["content"] != "\n".join(content.splitlines()).strip():
                raise RuntimeError(
                    f"body divergence for {project}/{entry_type} in {target.name}: "
                    "index and file disagree, refusing to sync"
                )
            return target
        candidates: list[Path] = []
        for path in self._entry_files(project, entry_type):
            parsed = self._parse_okf_file(path)
            if parsed is None:
                continue
            if self._make_dedup_key(entry_type, project, parsed["content"]) != dedup_key:
                continue
            if parsed["content"] != "\n".join(content.splitlines()).strip():
                raise RuntimeError(
                    f"body divergence for {project}/{entry_type} in {path.name}: "
                    "index and file disagree, refusing to sync"
                )
            candidates.append(path)
        if not candidates:
            raise RuntimeError(
                f"entry Markdown missing for {project}/{entry_type}: "
                "index row exists but no file matches, refusing to sync"
            )
        if len(candidates) > 1:
            raise RuntimeError(
                f"ambiguous entry Markdown for {project}/{entry_type}: "
                f"{len(candidates)} files match, refusing to sync"
            )
        return candidates[0]

    def _insert_row(
        self,
        entry_id: str,
        entry_type: str,
        project: str,
        content: str,
        tags_json: str,
        confidence: float,
        openspec_change_id: str | None,
        dedup_key: str,
        created_at: str,
        updated_at: str,
        *,
        relpath: str | None = None,
        commit: bool = True,
    ) -> None:
        """Insert a row and its Markdown mapping; optionally commit together."""
        self.db.execute(
            """INSERT INTO entries
               (id, entry_type, project, content, tags, confidence,
                openspec_change_id, dedup_key, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                entry_id,
                entry_type,
                project,
                content,
                tags_json,
                confidence,
                openspec_change_id,
                dedup_key,
                created_at,
                updated_at,
            ),
        )
        if relpath is not None:
            set_entry_file(self.db, entry_id, relpath)
        if commit:
            self.db.commit()

    def _profile_path(self, row: dict) -> Path:
        project = validate_project_key(row["project"])
        prefix = ("projects", *project.split("/"), self.type_dirs["profile"])
        relpath = entry_file_relpath(self.db, row["id"])
        parts = _validated_relpath_parts(relpath) if relpath else (*prefix, "profile.md")
        if parts[:-1] != prefix or not parts[-1].endswith(".md"):
            raise ValueError("profile mapping escapes its project/type")
        path = contained_path(self.storage_path, *parts)
        _require_regular_file(path, "profile Markdown")
        return path

    def _profile_text(self, row: dict) -> str:
        metadata = {
            "id": row["id"], "type": self.type_labels[self.type_dirs["profile"]],
            "title": f"Profile: {row['project']}",
            "description": f"Synthesized profile for {row['project']}.",
            "tags": _tags_list(row["tags"]), "timestamp": row["created_at"],
            "created_at": row["created_at"], "updated_at": row["updated_at"],
            "project": row["project"],
        }
        lines = ["---", *(f"{key}: {json.dumps(value, ensure_ascii=False)}" for key, value in metadata.items()), "---", "", row["content"]]
        return "\n".join(lines)

    def _profile_document(self, row: dict) -> Path | None:
        try:
            validate_project_key(row["project"])
        except ValueError:
            if entry_file_relpath(self.db, row["id"]) is None:
                return None
            raise
        path = self._profile_path(row)
        if not path.exists():
            if entry_file_relpath(self.db, row["id"]):
                raise ValueError("mapped profile Markdown is missing; restore or reconcile a copy")
            return None
        parsed = self._parse_okf_file(path)
        if not parsed or parsed["entry_type"] != "profile" or parsed["id"] != row["id"] or parsed["project"] != row["project"]:
            raise ValueError("profile Markdown identity conflict; reconcile a copy")
        return path

    def materialize_profiles(self) -> int:
        """Export legacy DB-only profiles without changing entry rows or identities."""
        created = []
        with vault_write_lock(self.storage_path):
            self._check_storage_files()
            try:
                with self.db:
                    for row in self.db.execute("SELECT * FROM entries WHERE entry_type = 'profile'").fetchall():
                        data = dict(row)
                        path = self._profile_document(data)
                        if path is None:
                            path = self._profile_path(data)
                            relative = file_relpath_for(self.storage_path, path)
                            _ensure_contained_dirs(self.storage_path, *relative.split("/")[:-1])
                            created.append(path)
                            atomic_write_text(path, self._profile_text(data))
                        elif self._parse_okf_file(path)["content"] != "\n".join(data["content"].splitlines()).strip():
                            raise ValueError("profile Markdown and database diverge; reconcile a copy")
                        set_entry_file(self.db, data["id"], file_relpath_for(self.storage_path, path))
                return len(created)
            except BaseException:
                for path in created:
                    path.unlink(missing_ok=True)
                raise

    def upsert_profile(
        self,
        project: str,
        content: str,
        tags: list[str] | None = None,
    ) -> dict:
        """Persist one replaceable OKF profile per project and update its index."""
        if not content or not content.strip():
            raise ValueError("content must not be empty")
        project = validate_project_key(project)
        now = datetime.now(timezone.utc).isoformat()
        vocab_file = self.storage_path / VOCAB_FILENAME
        committed = False
        path = None
        original = None
        written = False
        with vault_write_lock(self.storage_path):
            self._check_storage_files()
            _preflight_project_index(self.storage_path, project, self.type_order)
            vocab_backup = vocab_file.read_bytes() if vocab_file.exists() else None
            try:
                existing = self.db.execute(
                    "SELECT * FROM entries WHERE project = ? AND entry_type = 'profile'", (project,),
                ).fetchone()
                canonical, new_tags = self._normalize_for_store(tags)
                invalid_hist = []
                all_new = new_tags
                if existing:
                    data = dict(existing)
                    valid_hist, invalid_hist = split_valid(_tags_list(data["tags"]))
                    vocab = load_vocabulary(self.storage_path)
                    base, exist_new = normalize_tags(valid_hist, vocab, register=True)
                    if exist_new:
                        save_vocabulary(self.storage_path, vocab)
                    final_tags = stable_union(stable_union(base, invalid_hist), canonical)
                    all_new = stable_union(exist_new, new_tags)
                    self._profile_document(data)
                else:
                    data = {"id": str(uuid.uuid4()), "entry_type": "profile", "project": project,
                            "confidence": 1.0, "openspec_change_id": None,
                            "dedup_key": f"profile:{project}", "created_at": now}
                    final_tags = canonical
                data.update(content=content, tags=json.dumps(final_tags), updated_at=now)
                path = self._profile_path(data)
                if path.exists():
                    if existing is None:
                        raise ValueError("unindexed profile Markdown exists; rebuild a copy first")
                    original = path.read_text(encoding="utf-8")
                relative = file_relpath_for(self.storage_path, path)
                _ensure_contained_dirs(self.storage_path, *relative.split("/")[:-1])
                atomic_write_text(path, self._profile_text(data))
                written = True
                if existing:
                    self.db.execute("UPDATE entries SET content = ?, tags = ?, updated_at = ? WHERE id = ?",
                                    (content, data["tags"], now, data["id"]))
                else:
                    self._insert_row(data["id"], "profile", project, content, data["tags"], 1.0,
                                     None, data["dedup_key"], now, now, commit=False)
                set_entry_file(self.db, data["id"], relative)
                self.db.commit()
                committed = True
                self._regenerate_project_index(project)
                data.update(created=existing is None, updated=existing is not None, tags=final_tags,
                            new_tags=all_new, invalid_existing=invalid_hist)
                return data
            except BaseException:
                if committed:
                    raise
                self.db.rollback()
                if path is not None and written:
                    if original is None:
                        path.unlink(missing_ok=True)
                    else:
                        atomic_write_text(path, original)
                if vocab_backup is None:
                    vocab_file.unlink(missing_ok=True)
                else:
                    atomic_write_text(vocab_file, vocab_backup.decode("utf-8"))
                raise

    def store_source(
        self,
        url: str,
        title: str,
        description: str,
        source_kind: str,
        tags: list[str] | None = None,
        content: str | None = None,
        supersedes: str | None = None,
    ) -> dict:
        """Store a Source entry under memory/raw/<slug>.md.

        Dedup key: (source_url, slug). Same URL returns existing slug.
        Same slug + different content raises SourceImmutableError.
        """
        if not url or not url.strip():
            raise ValueError("url must not be empty")
        if not title or not title.strip():
            raise ValueError("title must not be empty")
        if not description or not description.strip():
            raise ValueError("description must not be empty")
        if source_kind not in SOURCE_KINDS:
            raise ValueError(
                f"invalid source_kind: {source_kind!r}. "
                f"Must be one of {sorted(SOURCE_KINDS)}"
            )

        slug = _slug(title)
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")

        vocab_file = self.storage_path / VOCAB_FILENAME
        committed = False
        with vault_write_lock(self.storage_path):
            self._check_storage_files()
            okf_path = contained_path(self.storage_path, "raw", f"{slug}.md")
            _require_regular_file(okf_path, "source Markdown")
            url_dedup_key = f"source:url:{url}"
            existing_by_url = self.db.execute(
                "SELECT * FROM entries WHERE dedup_key = ?", (url_dedup_key,)
            ).fetchone()
            if existing_by_url:
                return {
                    "id": existing_by_url["id"], "slug": existing_by_url["id"],
                    "created": False, "updated": False,
                    "tags": _tags_list(existing_by_url["tags"]), "new_tags": [],
                }
            # Backup the vocabulary under the lock so a concurrent writer's
            # newer vocab is never clobbered by our rollback.
            vocab_backup = (
                vocab_file.read_text(encoding="utf-8") if vocab_file.exists() else None
            )
            vocab = load_vocabulary(self.storage_path)
            canonical, new_tags = normalize_tags(tags, vocab, register=True)
            vocab_written = False
            try:
                # Slug collision: raise if a different URL reuses the slug with
                # different content; otherwise _write_okf_file disambiguates
                # with a numeric suffix.
                if okf_path.exists():
                    existing_text = okf_path.read_text(encoding="utf-8")
                    new_body = content or ""
                    if new_body and new_body not in existing_text:
                        raise SourceImmutableError(
                            f"source slug {slug!r} already exists with different content"
                        )

                extra_fields = {
                    "source_url": url,
                    "source_kind": source_kind,
                    "captured_at": now,
                }
                if supersedes:
                    extra_fields["supersedes"] = supersedes
                created_path: Path | None = None
                try:
                    created_path = _write_okf_file(
                        memory_path=self.storage_path,
                        type_labels=self.type_labels,
                        project=None,
                        entry_type="raw",
                        content=content or "",
                        description=description,
                        title=title,
                        tags=canonical,
                        timestamp=now,
                        extra_fields=extra_fields,
                    )
                    slug = created_path.stem
                    if new_tags:
                        save_vocabulary(self.storage_path, vocab)
                        vocab_written = True

                    # Insert into SQLite
                    entry_id = slug
                    # Dedup key uses URL so same URL always maps to same entry
                    dedup_key = f"source:url:{url}"
                    relpath = file_relpath_for(self.storage_path, created_path)
                    self._insert_row(
                        entry_id,
                        "source",
                        "",
                        content or "",
                        json.dumps(canonical),
                        1.0,
                        None,
                        dedup_key,
                        now,
                        now,
                        relpath=relpath,
                    )
                    committed = True  # _insert_row commits
                except BaseException:
                    # Once the DB is committed the .md must NOT be deleted —
                    # the row would survive as an orphan pointing nowhere.
                    if committed:
                        raise
                    try:
                        self.db.rollback()
                    except Exception:
                        pass
                    if created_path is not None:
                        try:
                            created_path.unlink()
                        except OSError:
                            pass
                    raise
                return {
                    "id": entry_id,
                    "slug": slug,
                    "created": True,
                    "updated": False,
                    "tags": canonical,
                    "new_tags": new_tags,
                }
            except BaseException:
                # Once the DB is committed the vocab must NOT be rolled back —
                # stale backup would clobber a concurrent writer's newer vocab.
                if committed:
                    raise
                if vocab_written:
                    if vocab_backup is None:
                        vocab_file.unlink(missing_ok=True)
                    else:
                        atomic_write_text(vocab_file, vocab_backup)
                raise

    def _scan_sources(self) -> list[dict]:
        """Scan raw/ for Source entries, sorted by file name descending."""
        try:
            raw_dir = contained_path(self.storage_path, "raw")
        except ValueError:
            return []
        try:
            st = os.lstat(raw_dir)
        except OSError:
            return []
        if _stat.S_ISLNK(st.st_mode) or not _stat.S_ISDIR(st.st_mode):
            return []
        try:
            scan = list(os.scandir(raw_dir))
        except OSError:
            return []
        files: list[Path] = []
        for item in scan:
            try:
                if item.is_symlink():
                    continue
                if item.is_file(follow_symlinks=False) and item.name.endswith(".md"):
                    files.append(raw_dir / item.name)
            except OSError:
                continue
        entries: list[dict] = []
        for f in sorted(files, key=lambda p: p.name, reverse=True):
            entry = self._parse_okf_file(f)
            if entry:
                entry["project"] = ""
                entries.append(entry)
        return entries

    def _iter_project_files(
        self,
        project: str | None,
        entry_type: str | None,
        excludes: list[str],
    ):
        """Yield ``(project_key, path)`` for OKF files, nested projects included.

        The project key is the path relative to ``projects/`` minus the
        trailing type directory (``org/repo`` for
        ``projects/org/repo/decisions/x.md``). Exclusions filter keys before
        any file body is read.
        """
        try:
            projects_dir = contained_path(self.storage_path, "projects")
        except ValueError:
            return
        if entry_type == "source":
            return
        if entry_type:
            wanted = {self.type_dirs.get(entry_type, entry_type + "s")}
        else:
            wanted = set(self.type_dirs.values())
        try:
            st = os.lstat(projects_dir)
        except OSError:
            return
        if _stat.S_ISLNK(st.st_mode) or not _stat.S_ISDIR(st.st_mode):
            return
        walk_root = projects_dir
        if project is not None:
            if not isinstance(project, str):
                return
            try:
                canonical_project = validate_project_key(project)
                walk_root = contained_path(
                    projects_dir, *canonical_project.split("/")
                )
            except ValueError:
                return
            if _project_excluded(project, excludes):
                return
            try:
                st = os.lstat(walk_root)
            except OSError:
                return
            if _stat.S_ISLNK(st.st_mode) or not _stat.S_ISDIR(st.st_mode):
                return
        root_len = len(str(projects_dir)) + 1
        walk_root_str = str(walk_root)
        found: list[tuple[tuple[str, ...], str, str]] = []
        stack: list[tuple[str, bool]] = [(walk_root_str, project is not None)]
        while stack:
            dirpath, is_root = stack.pop()
            try:
                with os.scandir(dirpath) as it:
                    entries = list(it)
            except OSError:
                continue
            dirnames: list[str] = []
            filenames: list[str] = []
            for entry in entries:
                try:
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        dirnames.append(entry.name)
                    elif entry.is_file(follow_symlinks=False):
                        filenames.append(entry.name)
                except OSError:
                    continue
            if project is not None:
                # An exact project only has entries directly in its type dirs.
                if is_root:
                    dirnames = [d for d in dirnames if d in wanted]
                    for name in sorted(dirnames, reverse=True):
                        stack.append((os.path.join(dirpath, name), False))
                    continue
                dirnames.clear()
            else:
                for name in sorted(dirnames, reverse=True):
                    stack.append((os.path.join(dirpath, name), False))
            parts = tuple(dirpath[root_len:].split(os.sep))
            if len(parts) < 2 or parts[-1] not in wanted:
                continue
            key = "/".join(parts[:-1])
            if project is not None and key != project:
                continue
            if _project_excluded(key, excludes):
                continue
            prefix = dirpath + os.sep
            found.extend(
                (parts + (name,), key, prefix + name)
                for name in filenames
                if name.endswith(".md") and name != "index.md"
            )
        # The same path-parts order as sorted(Path.rglob), including timestamp ties.
        found.sort()
        for _, key, path in found:
            yield key, path

    def _profile_rows(
        self,
        project: str | None,
        excludes: list[str],
        canon_tags: list[str],
    ) -> list[dict]:
        """DB profile rows for a project, honoring exclusions and tag filter."""
        sql = "SELECT * FROM entries WHERE entry_type = 'profile'"
        params: list = []
        if project is not None:
            sql += " AND project = ?"
            params.append(project)
        out = []
        for r in self.db.execute(sql, params).fetchall():
            d = dict(r)
            path = self._profile_document(d)
            if path is not None:
                parsed = self._parse_okf_file(path)
                for field in ("content", "tags", "created_at", "updated_at"):
                    d[field] = parsed[field]
            if _project_excluded(d["project"], excludes):
                continue
            if canon_tags and not any(
                t in _tags_list(d.get("tags")) for t in canon_tags
            ):
                continue
            out.append(d)
        return out

    def _exclusion_clause(self, excludes: list[str]) -> tuple[str, list]:
        """SQL fragment excluding exact full project keys (no prefix matching)."""
        frags: list[str] = []
        params: list = []
        for e in excludes:
            frags.append("e.project != ?")
            params.append(e)
        return (" AND " + " AND ".join(frags)) if frags else "", params

    def search_entries(
        self,
        project: str | None = None,
        entry_type: str | None = None,
        tags: list[str] | None = None,
        query: str | None = None,
        match: str = "any",
        max_results: int = 50,
        exclude_projects: list[str] | None = None,
        include_profiles: bool = False,
    ) -> list[dict]:
        """Search entries.

        Contract semantics: ``entry_type='source'`` opts into global Sources
        (combining it with ``project`` is an error); without ``entry_type``,
        Sources and profiles are excluded (profiles live behind
        ``get_profile``/``export_memories``). ``exclude_projects`` drops full
        nested project keys in SQL before rows/LIMIT and before Markdown
        bodies are read. Query terms match with OR semantics by default and
        with AND when ``match='all'``; a quoted span matches the exact phrase
        either way. Tag filters are OR over canonical tags. FTS queries rank
        by bm25 ascending with updated_at tiebreak; scans sort updated_at
        desc. ``max_results`` is a positive int (the MCP tool caps it at 200;
        exports pass a large one).
        """
        if match not in ("any", "all"):
            raise ValueError(f"match must be 'any' or 'all', got {match!r}")
        if (
            not isinstance(max_results, int)
            or isinstance(max_results, bool)
            or max_results < 1
        ):
            raise ValueError(
                f"max_results must be a positive int, got {max_results!r}"
            )
        excludes = list(exclude_projects or [])
        if project is not None:
            project = validate_project_key(project)
        if entry_type == "source":
            if project is not None:
                raise ValueError(
                    "entry_type='source' cannot be combined with 'project': "
                    "sources are global"
                )
        canon_tags, _ = self._normalize_for_query(tags) if tags else ([], [])
        terms = _fts_terms(query) if query else []

        if terms:
            # FTS5 treats bare words as boolean operators; terms arrive as
            # quoted literals/phrases joined with OR (default) or AND.
            joiner = " AND " if match == "all" else " OR "
            fts_query = joiner.join(terms)
            # Single round trip: bm25 ranks in the same query that fetches
            # the rows (bm25() is negative: more negative = more relevant).
            sql = (
                "SELECT e.*, bm25(entries_fts, 1.0, 3.0) AS score "
                "FROM entries_fts "
                "JOIN entries e ON e.rowid = entries_fts.rowid "
                "WHERE entries_fts MATCH ?"
            )
            params: list = [fts_query]
            if entry_type:
                sql += " AND e.entry_type = ?"
                params.append(entry_type)
            elif include_profiles:
                sql += " AND e.entry_type != 'source'"
            else:
                sql += " AND e.entry_type NOT IN ('source', 'profile')"
            if project:
                sql += " AND e.project = ?"
                params.append(project)
            excl_sql, excl_params = self._exclusion_clause(excludes)
            sql += excl_sql
            params.extend(excl_params)
            if canon_tags:
                tag_ph = ",".join("?" * len(canon_tags))
                sql += (
                    " AND EXISTS (SELECT 1 FROM json_each(e.tags) "
                    f"WHERE json_each.value IN ({tag_ph}))"
                )
                params.extend(canon_tags)
            sql += " ORDER BY score ASC, e.updated_at DESC LIMIT ?"
            params.append(max_results)
            results = [dict(r) for r in self.db.execute(sql, params).fetchall()]
            for r in results:
                r["score"] = round(r["score"], 3)
            return results

        results: list[dict] = []
        for key, md in self._iter_project_files(project, entry_type, excludes):
            entry = self._parse_okf_file(md)
            if entry and entry["entry_type"] not in ("profile", "source"):
                entry["project"] = key
                results.append(entry)

        # Sources are opt-in only (entry_type='source', no project filter).
        if entry_type == "source":
            results.extend(self._scan_sources())
        elif entry_type == "profile" or (include_profiles and entry_type is None):
            results.extend(self._profile_rows(project, excludes, []))

        if canon_tags:
            wanted_tags = set(canon_tags)
            results = [
                r
                for r in results
                if not wanted_tags.isdisjoint(_tags_list(r.get("tags")))
            ]

        results.sort(key=lambda r: r.get("updated_at", ""), reverse=True)
        results = results[:max_results]
        memories = [entry for entry in results if entry["entry_type"] not in ("profile", "source")]
        if not memories:
            return results
        version = (self.db, self.db.total_changes, self.db.execute("PRAGMA data_version").fetchone()[0])
        if self._identity_version != version:
            self._identity_cache.clear()
            self._identity_version = version
        cache = {} if self.db.in_transaction else self._identity_cache
        pending = []
        for entry in memories:
            key = (entry["project"], entry["entry_type"], entry["id"], entry["content"])
            if key in cache:
                entry["id"] = cache[key]
            else:
                pending.append((key, entry))
        for offset in range(0, len(pending), 200):
            group = pending[offset:offset + 200]
            by_path = {
                f"projects/{entry['project']}/{self.type_dirs[entry['entry_type']]}/{entry['id']}.md": entry
                for _, entry in group
            }
            by_key = {self._make_dedup_key(entry["entry_type"], entry["project"], entry["content"]): entry for _, entry in group}
            placeholders = ",".join("?" * len(group))
            key_placeholders = ",".join("?" * len(by_key))
            indexed = self.db.execute(
                "SELECT f.relpath, e.id, e.dedup_key FROM entry_files f "
                f"JOIN entries e ON e.id = f.entry_id WHERE f.relpath IN ({placeholders}) "
                "UNION ALL SELECT NULL, e.id, e.dedup_key FROM entries e "
                "LEFT JOIN entry_files f ON f.entry_id = e.id "
                f"WHERE e.dedup_key IN ({key_placeholders}) AND f.entry_id IS NULL",
                [*by_path, *by_key],
            )
            for row in indexed:
                entry = by_path.get(row["relpath"]) if row["relpath"] is not None else by_key.get(row["dedup_key"])
                if entry is not None:
                    entry["id"] = row["id"]
            if len(cache) + len(group) > 50_000:
                cache.clear()
            for key, entry in group:
                cache[key] = entry["id"]
        return results

    def list_tags(
        self,
        query: str | None = None,
        project: str | None = None,
        exclude_projects: list[str] | None = None,
        limit: int = 20,
    ) -> dict:
        """List vocabulary tags with usage counts.

        Counts cover eligible memory files (Markdown, source of truth) plus
        DB profiles; Sources never count. Each entry contributes at most 1
        per tag. ``project``/``exclude_projects`` restrict to used tags only
        (zero-count tags hidden so filters never mislead); without them,
        zero-count vocabulary tags are listed. Query tokens match OR,
        case-insensitive literal, over name/aliases/description. Order: exact
        name/alias match first, then count desc, then name.
        """
        if (
            not isinstance(limit, int)
            or isinstance(limit, bool)
            or not 1 <= limit <= 50
        ):
            raise ValueError(f"limit must be an int in [1, 50], got {limit!r}")
        excludes = list(exclude_projects or [])
        filtered = project is not None or bool(excludes)
        if project is not None:
            project = validate_project_key(project)
        vocab = self._vocab_readonly()
        canon_map = vocab.get("canonical") or {}

        qlower = query.strip().lower() if query and query.strip() else None
        qtokens = qlower.split() if qlower else []
        ambiguous = _canonical_map(vocab)["ambiguous"]
        for tok in qtokens:
            key = tok.strip().lower()
            if key in ambiguous:
                raise VocabularyError(
                    f"ambiguous alias {tok!r}: claimed by {ambiguous[key]}"
                )

        # Many entries have the same tag list; decode each distinct list once.
        tag_lists: Counter[str] = Counter()
        for _key, md in self._iter_project_files(project, None, excludes):
            entry = self._parse_okf_file(md)
            if entry and entry["entry_type"] not in ("profile", "source"):
                tag_lists[entry["tags"]] += 1
        for prow in self._profile_rows(project, excludes, []):
            tag_lists[prow["tags"]] += 1

        counts: Counter[str] = Counter()
        for raw, n in tag_lists.items():
            for t in set(_tags_list(raw)):
                counts[t] += n

        items = []
        for name, meta in canon_map.items():
            if not isinstance(name, str):
                continue
            aliases = (
                [a for a in (meta.get("aliases") or []) if isinstance(a, str)]
                if isinstance(meta, dict)
                else []
            )
            desc = (
                meta.get("description") if isinstance(meta, dict) else None
            )
            count = counts.get(name, 0)
            if filtered and count == 0:
                continue
            if qtokens:
                hay = " ".join([name, *aliases, desc or ""]).lower()
                if not any(tok in hay for tok in qtokens):
                    continue
            exact = bool(
                qlower
                and (
                    qlower == name.lower()
                    or qlower in [a.lower() for a in aliases]
                )
            )
            item: dict = {
                "name": name,
                "aliases": aliases,
                "count": count,
            }
            if desc:
                item["description"] = desc
            items.append((0 if exact else 1, -count, name, item))

        items.sort(key=lambda t: (t[0], t[1], t[2]))
        tags_out = [t[3] for t in items]
        truncated = len(tags_out) > limit
        return {"tags": tags_out[:limit], "truncated": truncated}

    def _entry_revision(
        self,
        tags: list[str],
        content: str,
        updated_at: str,
        file_text: str | None,
    ) -> str:
        """Short hash revision over DB tags/content/date plus file body."""
        h = hashlib.sha1()
        h.update(json.dumps(tags, sort_keys=True).encode("utf-8"))
        h.update(b"\x00")
        h.update((content or "").encode("utf-8"))
        h.update(b"\x00")
        h.update((updated_at or "").encode("utf-8"))
        if file_text is not None:
            h.update(b"\x00")
            h.update(file_text.encode("utf-8"))
        return h.hexdigest()[:16]

    def update_memory_tags(
        self,
        project: str | None,
        entry_type: str,
        entry_id: str,
        tags: list[str] | None,
        dry_run: bool = True,
        expected_revision: str | None = None,
    ) -> dict:
        """Tags-only maintenance. Dry run by default (reads, never writes).

        Resolves the target by id (fail closed on missing/ambiguity/body
        divergence), returns before/after tag sets plus a revision hash over
        DB and file state. Applying (``dry_run=False``) requires the current
        ``expected_revision`` and replaces tags explicitly — body, URL, title,
        identity, dedup key and original dates are preserved (``updated_at``
        advances). Profiles are DB-only; sources resolve globally (project
        optional, must be empty when given).
        """
        if not entry_type or not str(entry_type).strip():
            raise ValueError("entry_type must not be empty")
        if not entry_id or not str(entry_id).strip():
            raise ValueError("id must not be empty")
        entry_type = str(entry_type).strip()
        entry_id = str(entry_id).strip()

        # CAS + writes share one lock with the row/file reads: without it,
        # two concurrent applies with the same expected_revision both pass.
        with vault_write_lock(self.storage_path):
            self._check_storage_files()
            if entry_type == "profile":
                if project is None or not isinstance(project, str) or project == "":
                    raise ValueError("project is required for profile tags")
                project = validate_project_key(project)
                row = self.db.execute(
                    "SELECT * FROM entries WHERE project = ? AND entry_type = 'profile'",
                    (project,),
                ).fetchone()
                if row is None:
                    raise RuntimeError(f"profile missing for project {project!r}")
                if row["id"] != entry_id:
                    raise RuntimeError(
                        f"profile id mismatch for project {project!r}: "
                        "refusing to retag"
                    )
                target = ("profile", dict(row), self._profile_document(dict(row)))
            elif entry_type == "source":
                if project is not None and project != "":
                    raise ValueError(
                        "sources are global: project must be omitted or empty"
                    )
                row = self.db.execute(
                    "SELECT * FROM entries WHERE id = ? AND entry_type = 'source'",
                    (entry_id,),
                ).fetchone()
                if row is None:
                    raise RuntimeError(f"source {entry_id!r} not found")
                if (
                    not entry_id
                    or "/" in entry_id
                    or "\\" in entry_id
                    or entry_id in (".", "..")
                ):
                    raise RuntimeError(f"invalid source id {entry_id!r}")
                # Source retag uses the indexed raw path when present; a
                # reindex-renamed source must still be a direct raw/<name>.md
                # file and keep its database/URL identity.
                try:
                    mapped = entry_file_relpath(self.db, entry_id)
                except sqlite3.OperationalError as exc:
                    if "no such table: entry_files" in str(exc):
                        mapped = None
                    else:
                        raise
                rel = f"raw/{entry_id}.md" if mapped is None else mapped
                rel_parts = _validated_relpath_parts(rel)
                if len(rel_parts) != 2 or rel_parts[0] != "raw" or not rel_parts[-1].endswith(".md"):
                    raise RuntimeError(
                        f"source file mapping for {entry_id!r} is outside raw/: "
                        f"{rel!r}"
                    )
                src_file = contained_path(self.storage_path, *rel_parts)
                parsed = self._parse_okf_file(src_file)
                if parsed is None or parsed["entry_type"] != "source":
                    raise RuntimeError(f"missing or invalid Source Markdown: {rel}")
                if parsed["content"] != "\n".join(row["content"].splitlines()).strip():
                    raise RuntimeError(
                        f"source body divergence for {entry_id!r} in "
                        f"{rel_parts[-1]}: index and file disagree, refusing to retag"
                    )
                source_url = parsed.get("source_url")
                if (source_url or row["dedup_key"].startswith("source:url:")) and row["dedup_key"] != f"source:url:{source_url}":
                    raise RuntimeError(
                        f"source URL divergence for {entry_id!r} in {rel}: refusing to retag"
                    )
                target = ("source", dict(row), src_file)
            else:
                if entry_type not in self.valid_types:
                    raise ValueError(f"invalid entry_type: {entry_type!r}")
                if project is None or not isinstance(project, str) or project == "":
                    raise ValueError("project is required for memory tags")
                project = validate_project_key(project)
                row = self.db.execute(
                    "SELECT * FROM entries WHERE id = ? AND entry_type = ? "
                    "AND project = ?",
                    (entry_id, entry_type, project),
                ).fetchone()
                if row is None:
                    raise RuntimeError(
                        f"entry {entry_id!r} not found for "
                        f"{project}/{entry_type}"
                    )
                rowd = dict(row)
                target_file = self._resolve_entry_file(
                    project,
                    entry_type,
                    rowd["dedup_key"],
                    rowd["content"],
                    entry_id=rowd["id"],
                )
                target = ("memory", rowd, target_file)

            _kind, rowd, file_path = target
            stored = _tags_list(rowd.get("tags"))
            file_text = (
                file_path.read_text(encoding="utf-8") if file_path else None
            )
            revision = self._entry_revision(
                stored, rowd.get("content") or "", rowd.get("updated_at") or "",
                file_text,
            )

            if dry_run:
                # Read-only: resolve aliases, never register, never persist.
                after, _ = self._normalize_for_query(tags)
                return {
                    "id": entry_id,
                    "project": project,
                    "entry_type": entry_type,
                    "dry_run": True,
                    "applied": False,
                    "before": stored,
                    "after": after,
                    "revision": revision,
                    "new_tags": [],
                    "invalid_existing": [],
                }

            if not expected_revision or expected_revision != revision:
                raise RuntimeError(
                    "stale or missing expected_revision: re-read the entry "
                    "(dry_run) and retry with the current revision"
                )

            vocab_file = self.storage_path / VOCAB_FILENAME
            if file_path is not None:
                _require_regular_file(file_path, "entry markdown")
            vocab_backup = (
                vocab_file.read_text(encoding="utf-8") if vocab_file.exists() else None
            )
            replaced: list[tuple[Path, str]] = []
            committed = False
            try:
                after, new_tags = self._normalize_for_store(tags)
                now = datetime.now(timezone.utc).isoformat()
                if file_path is not None:
                    assert file_text is not None
                    replaced.append((file_path, file_text))
                    try:
                        rel = file_path.relative_to(self.storage_path.resolve())
                    except ValueError as exc:
                        raise ValueError(
                            f"path escapes the vault root: {file_path}"
                        ) from exc
                    contained_path(
                        self.storage_path,
                        *_validated_relpath_parts(rel.as_posix()),
                    )
                    atomic_write_text(
                        file_path,
                        _replace_frontmatter_tags(file_text, after, updated_at=now if entry_type == "profile" else None),
                    )
                self.db.execute(
                    "UPDATE entries SET tags = ?, updated_at = ? WHERE id = ?",
                    (json.dumps(after), now, entry_id),
                )
                self.db.commit()
                committed = True
                new_revision = self._entry_revision(
                    after, rowd.get("content") or "", now,
                    file_path.read_text(encoding="utf-8")
                    if file_path is not None
                    else None,
                )
                return {
                    "id": entry_id,
                    "project": project,
                    "entry_type": entry_type,
                    "dry_run": False,
                    "applied": True,
                    "before": stored,
                    "after": after,
                    "revision": new_revision,
                    "new_tags": new_tags,
                    "invalid_existing": [],
                }
            except BaseException:
                # Once the DB is committed the file/vocab must NOT be rolled
                # back — the row survives and its .md would lose the new tags.
                if committed:
                    raise
                try:
                    self.db.rollback()
                except Exception:
                    pass
                for path, original in replaced:
                    try:
                        atomic_write_text(path, original)
                    except OSError:
                        pass
                try:
                    if vocab_backup is None:
                        if vocab_file.exists():
                            vocab_file.unlink()
                    else:
                        atomic_write_text(vocab_file, vocab_backup)
                except OSError:
                    pass
                raise

    def export_entries(
        self,
        project: str,
        entry_type: str | None = None,
        tags: list[str] | None = None,
    ) -> list[dict]:
        """Export all entries for a project, optionally filtered by type/tags.

        Unlike search, export includes DB profiles with no result limit.
        """
        return self.search_entries(
            project=project,
            entry_type=entry_type,
            tags=tags,
            max_results=100000,
            include_profiles=True,
        )

    def get_profile(
        self,
        project: str,
        entry_type: str | None = None,
    ) -> list[dict]:
        """Retrieve the profile for a project.

        Defaults to ``profile`` entries: the tool is named get_profile, so an
        unfiltered call returning the 10 most recent rows of any type was a
        silent wrong answer. Pass ``entry_type`` to use it as a recency query.
        """
        entry_type = entry_type or "profile"
        if entry_type == "profile":
            return sorted(self._profile_rows(project, [], []), key=lambda row: row["updated_at"], reverse=True)[:10]
        sql = "SELECT * FROM entries WHERE project = ? AND entry_type = ?"
        params: list = [project, entry_type]
        sql += " ORDER BY updated_at DESC LIMIT 10"
        rows = self.db.execute(sql, params).fetchall()
        return [dict(r) for r in rows]

    def _regenerate_project_index(self, project: str) -> None:
        """Regenerate the project's derived index while holding the writer lock."""
        final_path = _preflight_project_index(self.storage_path, project, self.type_order)
        proj_dir = final_path.parent

        now = datetime.now(timezone.utc).isoformat()
        lines: list[str] = [
            "---",
            "type: Index",
            f"title: {project}",
            f"description: Project index for {project}.",
            "resource: ",
            "tags: [index]",
            f'timestamp: "{now}"',
            "---",
            "",
            f"# {project}\n",
        ]
        for tdir in self.type_order:
            tpath = proj_dir / tdir
            if not tpath.is_dir():
                continue
            label = self.type_labels.get(tdir, tdir.capitalize())
            entries = sorted(
                (f for f in tpath.iterdir() if f.suffix == ".md"),
                key=lambda p: p.name,
                reverse=True,
            )
            if not entries:
                continue
            lines.append(f"## {label}\n")
            for f in entries:
                parsed = self._parse_okf_file(f)
                if not parsed:
                    continue
                rel = f"{tdir}/{f.name}"
                title = parsed.get("description") or f.stem
                lines.append(f"- [{title}]({rel})")
            lines.append("")

        content = "\n".join(lines).rstrip() + "\n"
        atomic_write_text(final_path, content)
