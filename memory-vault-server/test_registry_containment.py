#!/usr/bin/env python3
"""Registry directory/path validation and process-local cache freeze."""

from __future__ import annotations

import shutil
import sys
import tempfile
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parent
REPO_VAULT = SERVER_DIR.parent / "memory-vault"
sys.path.insert(0, str(SERVER_DIR))

import registry


def yaml_dir(directory: str) -> str:
    return f"""types:
  - name: fact
    singular: fact
    directory: {directory!r}
    tool: store_fact
    template: templates/fact.md
    project_attached: true
    extraction_hint: test
"""


def test_invalid_directories(tmp: Path) -> None:
    bad = ["../escape", "a/b", "a\\b", "C:drive", " lead", "trail ", ".", "..",
           "a\x00b", "a\nb", "a\x9fb", "a\x85b"]
    for directory in bad:
        root = tmp / ("bad-" + str(len(list(tmp.iterdir()))))
        root.mkdir()
        (root / "type-registry.yaml").write_text(
            yaml_dir(directory), encoding="utf-8"
        )
        registry.load_type_registry.cache_clear()
        try:
            registry.load_type_registry(root)
        except registry.RegistryValidationError:
            continue
        raise AssertionError(f"invalid registry directory accepted: {directory!r}")
    registry.load_type_registry.cache_clear()


def test_valid_internal_space_and_unicode(tmp: Path) -> None:
    for i, directory in enumerate(["two words", "中文"]):
        root = tmp / f"ok-{i}"
        root.mkdir()
        (root / "type-registry.yaml").write_text(
            yaml_dir(directory), encoding="utf-8"
        )
        registry.load_type_registry.cache_clear()
        types = registry.load_type_registry(root)
        assert types[0]["directory"] == directory


def test_frozen_until_restart(tmp: Path) -> None:
    root = tmp / "frozen"
    root.mkdir()
    (root / "type-registry.yaml").write_text(yaml_dir("facts"), encoding="utf-8")
    registry.load_type_registry.cache_clear()
    first = registry.load_type_registry(root)
    assert first[0]["directory"] == "facts"
    (root / "type-registry.yaml").write_text(
        yaml_dir("../escape"), encoding="utf-8"
    )
    # Process-local cache: a bad edit is not seen until cache_clear()/restart.
    cached = registry.load_type_registry(root)
    assert cached[0]["directory"] == "facts"
    registry.load_type_registry.cache_clear()
    try:
        registry.load_type_registry(root)
    except registry.RegistryValidationError:
        return
    raise AssertionError("bad edit accepted after cache clear")


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        registry.load_type_registry.cache_clear()
        test_invalid_directories(tmp_path)
        test_valid_internal_space_and_unicode(tmp_path)
        test_frozen_until_restart(tmp_path)
    print("ok: registry containment and frozen cache")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
