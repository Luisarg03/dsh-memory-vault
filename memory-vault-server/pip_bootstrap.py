#!/usr/bin/env python3
"""Serialized pip fallback for launcher.mjs (stdlib only).

The fallback owns its own ``.venv-pip`` (never the uv-managed ``.venv``) and
uses an OS kernel lock. The kernel drops the lock when the holder dies, so a
crash cannot leave a stale lock. Bootstrap children inherit the lock descriptor
while they run, so an orphaned venv/pip command finishes before the next
launcher mutates the same environment.

Exit 0 means `.venv-pip` matches the current requirements and imports the server dependencies. All
diagnostics go to stderr; stdout is reserved for the MCP server.

Bootstrap commands are bounded (``PIP_TIMEOUT`` / ``VENV_TIMEOUT``) so an
unreachable package index cannot retain the lock indefinitely. The Windows
``msvcrt`` lock path is present but not validated or guaranteed by tests.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

# POSIX uses flock (validated). The Windows branch uses msvcrt and is best-effort:
# it is not exercised or guaranteed by the test suite.
if os.name == "nt":
    import msvcrt
else:
    import fcntl

LOCK_NAME = ".venv-pip.lock"
VENV_NAME = ".venv-pip"
REPAIR_NAME = ".venv-pip.repair"
BACKUP_NAME = ".venv-pip.old"
LOCK_TIMEOUT = 120.0
PIP_TIMEOUT = 300.0
VENV_TIMEOUT = 120.0


def log(message: str) -> None:
    print(f"[memory-vault-server] {message}", file=sys.stderr, flush=True)


def venv_python(dir_path: Path, platform: str | None = None) -> Path:
    platform = platform or sys.platform
    if platform == "win32":
        return dir_path / VENV_NAME / "Scripts" / "python.exe"
    return dir_path / VENV_NAME / "bin" / "python"


def open_lock(path: Path) -> int:
    flags = os.O_RDWR | os.O_CREAT
    if hasattr(os, "O_CLOEXEC"):
        flags |= os.O_CLOEXEC
    fd = os.open(path, flags, 0o644)
    try:
        os.set_inheritable(fd, True)
    except (AttributeError, OSError):
        pass
    return fd


def _try_lock(fd: int) -> bool:
    if os.name == "nt":
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            return False
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False


def _unlock(fd: int) -> None:
    if os.name == "nt":
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        except OSError:
            pass
    else:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass


def run_child(argv: list[str], fd: int, timeout: float | None = None) -> int:
    kwargs: dict = {"stdout": subprocess.DEVNULL}
    if os.name != "nt":
        kwargs["pass_fds"] = (fd,)
    try:
        result = subprocess.run(argv, timeout=timeout, **kwargs)
        return result.returncode if isinstance(result.returncode, int) else 1
    except subprocess.TimeoutExpired:
        log(f"bootstrap command timed out after {timeout:.0f}s: {' '.join(argv)}")
        return 1
    except OSError as exc:
        log(f"bootstrap command failed to start ({argv[0]}): {exc}")
        return 1


def deps_ok(python: Path, fd: int) -> bool:
    if not python.is_file() or not os.access(python, os.X_OK):
        return False
    return run_child([str(python), "-c", "import mcp, yaml"], fd, timeout=60) == 0


def python_runs(python: Path, fd: int) -> bool:
    if not python.is_file() or not os.access(python, os.X_OK):
        return False
    return run_child([str(python), "-c", "import sys"], fd, timeout=30) == 0


def _pip_install(python: Path, dir_path: Path, fd: int, timeout: float) -> int:
    return run_child(
        [str(python), "-m", "pip", "install", "--quiet", "-r", str(dir_path / "requirements.txt")],
        fd,
        timeout=timeout,
    )


def _remove(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.exists():
        shutil.rmtree(path)


def _venv_cmd(platform: str) -> str | None:
    if platform == "win32":
        return shutil.which("py") or shutil.which("python")
    return shutil.which("python3") or shutil.which("python")


def ensure_venv(
    dir_path: Path,
    fd: int,
    platform: str,
    timeout: float = VENV_TIMEOUT,
) -> Path | None:
    """Create a fresh venv under the lock and swap it into place."""
    venv = dir_path / VENV_NAME
    repair = dir_path / REPAIR_NAME
    backup = dir_path / BACKUP_NAME
    _remove(repair)
    _remove(backup)
    venv_cmd = _venv_cmd(platform)
    if not venv_cmd:
        log(f"no python interpreter found on PATH to create {VENV_NAME}")
        return None
    log(f"uv preflight failed — creating fallback {VENV_NAME} with {venv_cmd}")
    code = run_child(
        [venv_cmd, "-m", "venv", str(repair)],
        fd,
        timeout=timeout,
    )
    if code != 0:
        _remove(repair)
        log(f"venv creation failed (exit {code}) — install uv or fix {venv_cmd}")
        return None
    if venv.exists():
        os.replace(venv, backup)
    os.replace(repair, venv)
    _remove(backup)
    return venv_python(dir_path, platform)


def bootstrap(
    dir_path: Path,
    platform: str | None = None,
    timeout: float | None = None,
    pip_timeout: float | None = None,
    venv_timeout: float | None = None,
) -> int:
    platform = platform or sys.platform
    dir_path = Path(dir_path)
    timeout = LOCK_TIMEOUT if timeout is None else timeout
    pip_timeout = PIP_TIMEOUT if pip_timeout is None else pip_timeout
    venv_timeout = VENV_TIMEOUT if venv_timeout is None else venv_timeout
    fd = open_lock(dir_path / LOCK_NAME)
    try:
        deadline = time.monotonic() + timeout
        while not _try_lock(fd):
            if time.monotonic() >= deadline:
                log(f"timed out after {timeout:.0f}s waiting for the pip bootstrap lock")
                return 1
            time.sleep(0.05)
        try:
            # Recheck only after holding the lock: a waiter always sees the
            # finished work of the previous holder.
            python = venv_python(dir_path, platform)
            requirements = (dir_path / "requirements.txt").read_bytes()
            installed = dir_path / VENV_NAME / ".memory-requirements.txt"
            if installed.is_file() and installed.read_bytes() == requirements and deps_ok(python, fd):
                return 0
            if python_runs(python, fd):
                log("refreshing pip venv dependencies from requirements.txt")
                if _pip_install(python, dir_path, fd, pip_timeout) == 0 and deps_ok(python, fd):
                    installed.write_bytes(requirements)
                    return 0
                log(f"pip install failed or timed out — replacing broken {VENV_NAME}")
            elif python.is_file():
                log(f"{VENV_NAME} interpreter is broken — replacing it")
            else:
                log(f"fallback {VENV_NAME} missing — creating it")
            python = ensure_venv(dir_path, fd, platform, timeout=venv_timeout)
            if python is None:
                return 1
            log("pip venv missing deps — pip install -r requirements.txt")
            pip_code = _pip_install(python, dir_path, fd, pip_timeout)
            if pip_code != 0:
                log(f"pip install failed (exit {pip_code}) — install uv, fix the network, or run the pip install manually")
                return 1
            if not deps_ok(python, fd):
                log("pip install finished but dependencies still cannot be imported")
                return 1
            installed.write_bytes(requirements)
            return 0
        finally:
            _unlock(fd)
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def main() -> int:
    return bootstrap(Path(__file__).resolve().parent)

if __name__ == "__main__":
    raise SystemExit(main())
