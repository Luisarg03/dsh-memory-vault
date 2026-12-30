"""Explicit local administration; no management tools are exposed over MCP."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from pathlib import Path

from registry import load_type_registry
from routing import DEFAULT_CONFIG, canonical_directory, load_config, validate_config
from tags import atomic_write_text, vault_write_lock


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", default=os.environ.get("MEMORY_VAULTS_CONFIG") or str(DEFAULT_CONFIG))
    commands = parser.add_subparsers(dest="command", required=True)
    vault = commands.add_parser("vault").add_subparsers(dest="action", required=True)
    vault.add_parser("list")
    add = vault.add_parser("add")
    add.add_argument("id")
    add.add_argument("--path", required=True)
    add.add_argument("--description", required=True)
    add.add_argument("--create", action="store_true")
    workspace = commands.add_parser("workspace").add_subparsers(dest="action", required=True)
    show = workspace.add_parser("show")
    show.add_argument("root")
    bind = workspace.add_parser("bind")
    bind.add_argument("root")
    bind.add_argument("--project", required=True)
    bind.add_argument("--default", required=True)
    bind.add_argument("--read", nargs="+")
    bind.add_argument("--write", nargs="+")
    args = parser.parse_args(argv)
    try:
        path = Path(args.config).expanduser().absolute()
        if args.action in ("list", "show"):
            config = load_config(path)
            result = config["vaults"] if args.action == "list" else config["workspaces"].get(canonical_directory(args.root))
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
        with vault_write_lock(path.parent):
            config = load_config(path) if path.exists() else {"version": 1, "vaults": {}, "workspaces": {}}
            if args.command == "vault":
                if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", args.id) or not args.description.strip():
                    raise ValueError("provide a valid vault ID and a description of its independent scope")
                if args.id in config["vaults"]:
                    raise ValueError("vault ID already registered")
                root = Path(args.path)
                if not root.is_absolute():
                    raise ValueError("vault path must be absolute")
                resolved = root.resolve()
                for existing in config["vaults"].values():
                    other = Path(existing["path"])
                    if resolved.is_relative_to(other) or other.is_relative_to(resolved):
                        raise ValueError("vault roots must not overlap")
                if args.create:
                    if root.exists():
                        raise ValueError("creation requires a new directory; omit --create to register an existing vault")
                    starter = Path(__file__).resolve().parent.parent / "vault"
                    if not starter.is_dir():
                        starter = Path(__file__).resolve().parent.parent / "memory-vault"
                    if not (starter / "type-registry.yaml").is_file():
                        raise ValueError("vault starter is missing from this installation")
                    root.mkdir(parents=True, mode=0o700)
                    for name in ("type-registry.yaml", "tag-vocabulary.json", "templates", "README.md"):
                        source = starter / name
                        if source.is_dir():
                            shutil.copytree(source, root / name)
                        elif source.is_file():
                            shutil.copyfile(source, root / name)
                            (root / name).chmod(0o600)
                load_type_registry(root.resolve(strict=True))
                config["vaults"][args.id] = {"path": str(root), "description": args.description}
            else:
                config["workspaces"][canonical_directory(args.root)] = {
                    "project": args.project, "default_vault": args.default,
                    "read_vaults": args.read or [args.default],
                    "write_vaults": args.write or [args.default],
                }
            validate_config(config)
            atomic_write_text(path, json.dumps(config, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps({"config": str(path), "reconnect_required": True}))
        return 0
    except (ValueError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
