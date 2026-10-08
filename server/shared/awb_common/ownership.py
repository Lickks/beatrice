"""Operator 属主与权限修复。

Server 以 root 跑，写出来的文件默认 root:root——operator 下的 Claude 就写不动
自己的工作区。这里的函数在 mkdir/write 之后把属主交还给 operator。

放在 common 是因为节点库、供给、隔离修复都要用，而它们本身不该依赖工作区
文件层。
"""

from __future__ import annotations

import os
import stat
from pathlib import Path

SSH_KEYS_DIR = "keys"


def chown_path_to_operator(
    path: Path,
    *,
    uid: int | None,
    gid: int | None,
    mode: int | None = None,
    strict: bool = False,
) -> None:
    """Best-effort chown/chmod so operator Claude (non-root) can write workspace files.

    Server HTTP/RPC runs as root and historically created import uploads as root:root
    644/755 — Claude under isolation then cannot write the workspace cwd and falls
    back to $HOME/docs. Call after mkdir/write when operator uid/gid are known.
    No-op when uid/gid missing or on non-POSIX / permission errors (log not required
    here; callers treat ownership as best-effort hardening).
    """
    if uid is None or gid is None:
        return
    try:
        os.chown(path, int(uid), int(gid), follow_symlinks=False)
        if mode is not None:
            path.chmod(mode, follow_symlinks=False)
    except (AttributeError, NotImplementedError, OSError, TypeError, ValueError):
        if strict:
            raise
        # Windows / unprivileged hosts: skip without failing the write.
        return


def chown_fd_to_operator(
    fd: int,
    *,
    uid: int | None,
    gid: int | None,
    mode: int | None = None,
) -> None:
    """fd-scoped twin of :func:`chown_path_to_operator`.

    Operates on an already-open file descriptor instead of re-resolving a path
    string, so a rename or symlink swap of that path after the caller opened it
    cannot redirect the chown/chmod. Used after O_NOFOLLOW-anchored directory
    creation during archive extraction, where root writes as a concurrent
    operator process races the path between the traversal check and the write.
    """
    if uid is None or gid is None:
        return
    try:
        os.fchown(fd, int(uid), int(gid))
        if mode is not None:
            os.fchmod(fd, mode)
    except (AttributeError, NotImplementedError, OSError, TypeError, ValueError):
        return


def chown_name_to_operator(
    dir_fd: int,
    name: str,
    *,
    uid: int | None,
    gid: int | None,
) -> None:
    """dir_fd-scoped twin of :func:`chown_path_to_operator` for a leaf whose own
    fd the caller no longer holds (e.g. after :func:`os.replace`).

    ``follow_symlinks=False`` means that even if ``name`` was swapped for a
    symlink in the gap between the write and this call, only the symlink itself
    is chowned, never whatever it points at.
    """
    if uid is None or gid is None:
        return
    try:
        os.chown(name, int(uid), int(gid), dir_fd=dir_fd, follow_symlinks=False)
    except (AttributeError, NotImplementedError, OSError, TypeError, ValueError):
        return


def chown_tree_to_operator(
    root: Path,
    *,
    uid: int | None,
    gid: int | None,
    strict: bool = False,
) -> int:
    """Recursively chown a tree without following links outside it."""
    if uid is None or gid is None:
        return 0
    root = Path(root)
    try:
        root_stat = root.lstat()
    except OSError:
        if strict:
            raise
        return 0
    if stat.S_ISLNK(root_stat.st_mode):
        if strict:
            raise OSError(f"repair root cannot be a symlink: {root}")
        return 0
    def walk_error(error: OSError) -> None:
        if strict:
            raise error

    n = 0
    try:
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False, onerror=walk_error):
            p = Path(dirpath)
            chown_path_to_operator(p, uid=uid, gid=gid, strict=strict)
            n += 1
            for name in list(dirnames):
                child = p / name
                try:
                    if child.is_symlink():
                        chown_path_to_operator(child, uid=uid, gid=gid, strict=strict)
                        dirnames.remove(name)
                        n += 1
                except OSError:
                    if strict:
                        raise
                    dirnames.remove(name)
            for name in filenames:
                chown_path_to_operator(p / name, uid=uid, gid=gid, strict=strict)
                n += 1
    except OSError:
        if strict:
            raise
        return n
    return n


def repair_ssh_tree_to_operator(
    ssh_dir: Path,
    *,
    uid: int | None,
    gid: int | None,
    strict: bool = False,
) -> int:
    """Repair legacy operator SSH ownership and modes during provision/Doctor.

    This is intentionally not called from read RPCs. New writes set ownership
    immediately; this function is only for centralized repair of historical
    root-owned or overly-permissive files.
    """
    ssh_dir = Path(ssh_dir)
    ssh_dir.mkdir(parents=True, exist_ok=True)
    (ssh_dir / SSH_KEYS_DIR).mkdir(parents=True, exist_ok=True)
    repaired = chown_tree_to_operator(ssh_dir, uid=uid, gid=gid, strict=strict)
    def walk_error(error: OSError) -> None:
        if strict:
            raise error

    for dirpath, dirnames, filenames in os.walk(ssh_dir, followlinks=False, onerror=walk_error):
        directory = Path(dirpath)
        if not directory.is_symlink():
            chown_path_to_operator(directory, uid=uid, gid=gid, mode=0o700, strict=strict)
        for name in filenames:
            child = directory / name
            if not child.is_symlink():
                chown_path_to_operator(child, uid=uid, gid=gid, mode=0o600, strict=strict)
        dirnames[:] = [name for name in dirnames if not (directory / name).is_symlink()]
    return repaired
