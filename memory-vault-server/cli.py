"""Memory server CLI helpers (memory path resolution + storage validation)."""

from __future__ import annotations

import os
import sys
from pathlib import Path


def get_memory_path() -> Path:
    """Vault root: `$MEMORY_PATH`, else `~/.memories`, else this checkout's starter.

    The last fallback keeps a bare `python server.py` (CI smoke test, dev) working
    before any vault exists at the default location.
    """
    env = os.environ.get("MEMORY_PATH")
    if env:
        return Path(env)
    home_vault = Path.home() / ".memories"
    if (home_vault / "type-registry.yaml").is_file():
        return home_vault
    return Path(__file__).resolve().parent.parent / "memory-vault"


def validate_storage_path(path: str) -> None:
    """Exit 1 with a clear message if `path` is missing or not a directory."""
    p = Path(path)
    if not p.exists():
        print(f"ERROR: Memory storage path does not exist: {path}", file=sys.stderr)
        print(f"  Run: mkdir -p {path}", file=sys.stderr)
        sys.exit(1)
    if not p.is_dir():
        print(f"ERROR: Memory storage path is not a directory: {path}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    from vault_admin import main

    raise SystemExit(main())
