from __future__ import annotations

import os
from pathlib import Path
from typing import Any


class FsError(Exception):
    def __init__(self, message: str, code: str = "fs_error") -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _is_relative_safe(rel: str) -> bool:
    if rel is None:
        return False
    # empty = root of workspace — allowed
    if rel == "" or rel == ".":
        return True
    if rel.startswith("/") or rel.startswith("\\"):
        return False
    # drive letter / UNC
    if len(rel) >= 2 and rel[1] == ":":
        return False
    if rel.startswith("\\\\") or rel.startswith("//"):
        return False
    parts = Path(rel.replace("\\", "/")).parts
    for p in parts:
        if p in ("..",):
            return False
        # reject empty weirdness already handled by Path
    return True


def resolve_under(root: Path, rel: str) -> Path:
    """Resolve rel under root; raise FsError on escape."""
    root = root.resolve()
    if not _is_relative_safe(rel):
        raise FsError("path must be relative and must not escape root", "fs_path_invalid")
    # normalize separators only — do NOT lstrip("./") which also strips
    # leading dots from hidden filenames (e.g. ".awb-turn-out.txt" → "awb-turn-out.txt").
    clean = rel.replace("\\", "/").strip()
    while clean.startswith("./"):
        clean = clean[2:]
    clean = clean.lstrip("/")
    if clean in ("", "."):
        target = root
    else:
        target = (root / clean).resolve()
    try:
        target.relative_to(root)
    except ValueError as e:
        raise FsError("path escapes personal root", "fs_path_escape") from e
    return target


def fs_list(root: Path, rel: str = "") -> dict[str, Any]:
    target = resolve_under(root, rel or "")
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    if not target.is_dir():
        raise FsError("not a directory", "fs_not_dir")
    entries = []
    with os.scandir(target) as it:
        for ent in sorted(it, key=lambda e: e.name.lower()):
            try:
                st = ent.stat(follow_symlinks=False)
                is_dir = ent.is_dir(follow_symlinks=False)
                is_link = ent.is_symlink()
            except OSError:
                continue
            entries.append(
                {
                    "name": ent.name,
                    "type": "dir" if is_dir else ("link" if is_link else "file"),
                    "size": 0 if is_dir else int(st.st_size),
                    "mtime": int(st.st_mtime),
                }
            )
    return {"path": rel or "", "entries": entries}


def fs_read(
    root: Path,
    rel: str,
    *,
    max_bytes: int = 2 * 1024 * 1024,
    as_text: bool = True,
) -> dict[str, Any]:
    target = resolve_under(root, rel)
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    if not target.is_file():
        raise FsError("not a file", "fs_not_file")
    size = target.stat().st_size
    if size > max_bytes:
        raise FsError(f"file too large ({size} > {max_bytes})", "fs_too_large")
    data = target.read_bytes()
    if as_text:
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as e:
            raise FsError("binary file rejected (utf-8 only in MVP)", "fs_binary") from e
        return {"path": rel, "size": size, "encoding": "utf-8", "content": text}
    import base64

    return {
        "path": rel,
        "size": size,
        "encoding": "base64",
        "content": base64.b64encode(data).decode("ascii"),
    }


def fs_write(root: Path, rel: str, content: str, *, encoding: str = "utf-8") -> dict[str, Any]:
    target = resolve_under(root, rel)
    if not rel or rel in (".", "/"):
        raise FsError("cannot write workspace root", "fs_path_invalid")
    target.parent.mkdir(parents=True, exist_ok=True)
    data = content.encode(encoding) if isinstance(content, str) else content
    target.write_bytes(data)
    return {"path": rel, "size": len(data), "written": True}


def fs_write_bytes(root: Path, rel: str, data: bytes) -> dict[str, Any]:
    """Write raw bytes (binary upload path)."""
    target = resolve_under(root, rel)
    if not rel or rel in (".", "/"):
        raise FsError("cannot write workspace root", "fs_path_invalid")
    if not isinstance(data, (bytes, bytearray)):
        raise FsError("content must be bytes", "fs_bad_content")
    target.parent.mkdir(parents=True, exist_ok=True)
    blob = bytes(data)
    target.write_bytes(blob)
    return {"path": rel, "size": len(blob), "written": True}


def fs_mkdir(root: Path, rel: str) -> dict[str, Any]:
    target = resolve_under(root, rel)
    if not rel or rel in (".",):
        raise FsError("invalid mkdir path", "fs_path_invalid")
    target.mkdir(parents=True, exist_ok=True)
    return {"path": rel, "created": True}


def fs_rename(root: Path, from_rel: str, to_rel: str) -> dict[str, Any]:
    """Rename or move one workspace entry without overwriting another entry."""
    source = resolve_under(root, from_rel)
    target = resolve_under(root, to_rel)
    resolved_root = root.resolve()
    if source == resolved_root or target == resolved_root:
        raise FsError("cannot rename workspace root", "fs_path_invalid")
    if not source.exists():
        raise FsError("source path not found", "fs_not_found")
    if target.exists():
        raise FsError("target path already exists", "fs_target_exists")
    if not target.parent.exists():
        raise FsError("target parent not found", "fs_not_found")
    if not target.parent.is_dir():
        raise FsError("target parent is not a directory", "fs_not_dir")
    try:
        source.rename(target)
    except OSError as e:
        raise FsError("failed to rename path", "fs_rename_failed") from e
    stat = target.stat()
    is_dir = target.is_dir()
    return {
        "path": to_rel,
        "type": "dir" if is_dir else "file",
        "size": 0 if is_dir else int(stat.st_size),
        "mtime": int(stat.st_mtime),
        "renamed": True,
    }


def fs_delete(root: Path, rel: str) -> dict[str, Any]:
    target = resolve_under(root, rel)
    if target == root.resolve():
        raise FsError("cannot delete workspace root", "fs_path_invalid")
    if not target.exists():
        raise FsError("path not found", "fs_not_found")
    if target.is_dir():
        # only empty dirs in MVP
        try:
            target.rmdir()
        except OSError as e:
            raise FsError("directory not empty", "fs_not_empty") from e
    else:
        target.unlink()
    return {"path": rel, "deleted": True}
