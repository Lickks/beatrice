"""Lightweight git status for AWB file-tree decorations.

Returns a per-path kind map only. Does not collect diffs — that stays on
``review_evidence`` for /review. Failures collapse to an empty non-git
result so the file tree never depends on this RPC.
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from typing import Any

MAX_STDOUT_BYTES = 512 * 1024
MAX_FILES = 4000
STATUS_TIMEOUT_SEC = 15
PROBE_TIMEOUT_SEC = 8

KIND_PRIORITY = {
    "untracked": 5,
    "added": 4,
    "deleted": 3,
    "renamed": 2,
    "modified": 1,
}

_EMPTY = {"is_git_repo": False, "files": [], "truncated": False}


def _git_env() -> dict[str, str]:
    env = os.environ.copy()
    env["GIT_CONFIG_COUNT"] = "1"
    env["GIT_CONFIG_KEY_0"] = "safe.directory"
    env["GIT_CONFIG_VALUE_0"] = "*"
    env["GIT_OPTIONAL_LOCKS"] = "0"
    return env


def _run(root: Path, args: list[str], timeout: int) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        ["git", *args],
        cwd=str(root),
        capture_output=True,
        timeout=timeout,
        env=_git_env(),
    )


def _kind_from_xy(xy: str) -> str | None:
    if len(xy) < 2:
        return None
    if xy == "??" or xy == "!!":
        return "untracked" if xy == "??" else None
    x, y = xy[0], xy[1]
    if x == "A" or y == "A":
        return "added"
    if x == "D" or y == "D":
        return "deleted"
    if x in ("R", "C") or y in ("R", "C"):
        return "renamed"
    if x in ("M", "T", "U") or y in ("M", "T", "U"):
        return "modified"
    if x == "?" or y == "?":
        return "untracked"
    if xy.strip():
        return "modified"
    return None


def _norm_path(raw: str) -> str:
    path = raw.strip().replace("\\", "/")
    if len(path) >= 2 and path[0] == '"' and path[-1] == '"':
        path = path[1:-1]
    return path.removeprefix("./").rstrip("/")


def parse_status_porcelain_z(blob: bytes) -> list[tuple[str, str]]:
    """Parse ``git status --porcelain=v1 -z`` into (path, kind) pairs."""
    if not blob:
        return []
    records = blob.split(b"\0")
    out: list[tuple[str, str]] = []
    i = 0
    while i < len(records):
        raw = records[i]
        i += 1
        if not raw:
            continue
        try:
            line = raw.decode("utf-8")
        except UnicodeDecodeError:
            line = raw.decode("utf-8", errors="replace")
        if len(line) < 3:
            continue
        xy = line[:2]
        path = _norm_path(line[3:] if line[2:3] == " " else line[2:])
        if xy[0] in ("R", "C") and i < len(records):
            # porcelain v1 -z: `R  <new>\0<old>\0`. Keep the first path, skip old.
            i += 1
        kind = _kind_from_xy(xy)
        if not path or not kind:
            continue
        out.append((path, kind))
    return out


def _pick(left: str, right: str) -> str:
    return left if KIND_PRIORITY.get(left, 0) >= KIND_PRIORITY.get(right, 0) else right


def merge_status_files(pairs: list[tuple[str, str]]) -> list[dict[str, str]]:
    by_path: dict[str, str] = {}
    for path, kind in pairs:
        prev = by_path.get(path)
        by_path[path] = kind if prev is None else _pick(prev, kind)
    return [{"path": path, "kind": kind} for path, kind in sorted(by_path.items())]


def _status_bytes(root: Path, untracked: str) -> bytes:
    proc = _run(
        root,
        ["status", "--porcelain=v1", f"--untracked-files={untracked}", "-z"],
        STATUS_TIMEOUT_SEC,
    )
    if proc.returncode not in (0, 1):
        return b""
    return proc.stdout or b""


def collect_git_status(root: Path) -> dict[str, Any]:
    """Read-only porcelain map for file-tree decorations."""
    root = Path(root).resolve()
    try:
        probe = _run(root, ["rev-parse", "--is-inside-work-tree"], PROBE_TIMEOUT_SEC)
    except (OSError, subprocess.TimeoutExpired):
        return dict(_EMPTY)
    if probe.returncode != 0 or probe.stdout.strip() != b"true":
        return dict(_EMPTY)

    truncated = False
    try:
        blob = _status_bytes(root, "all")
    except (OSError, subprocess.TimeoutExpired):
        return {"is_git_repo": True, "files": [], "truncated": True}

    if len(blob) > MAX_STDOUT_BYTES:
        truncated = True
        try:
            blob = _status_bytes(root, "normal")
        except (OSError, subprocess.TimeoutExpired):
            return {"is_git_repo": True, "files": [], "truncated": True}
        if len(blob) > MAX_STDOUT_BYTES:
            blob = blob[:MAX_STDOUT_BYTES]
            truncated = True

    files = merge_status_files(parse_status_porcelain_z(blob))
    if len(files) > MAX_FILES:
        files = files[:MAX_FILES]
        truncated = True
    return {"is_git_repo": True, "files": files, "truncated": truncated}
