"""Carry one control-plane-authorized engine transcript into a Team runtime."""

from __future__ import annotations

import json
import os
import re
import stat
from pathlib import Path
from uuid import UUID, uuid4

from awb_common.ownership import open_operator_dir, open_operator_parent


def transfer(operator, engine: str, session_id: str, source_home: Path, source_cwd: Path,
             target_home: Path, target_cwd: Path, *, through_assistant: str | None = None, legacy: bool = False) -> bool:
    """Publish without replacing a transcript already continued in the destination."""
    try:
        if str(UUID(session_id)) != session_id:
            return False
    except (TypeError, ValueError):
        return False
    base = (".xdt-server", "v1", engine + "-home")
    if engine == "claude":
        roots = ("projects",)
        slug = re.sub("[^a-zA-Z0-9]", "-", str(source_cwd))
    elif engine == "codex":
        roots = ("sessions", "archived_sessions")
    else:
        raise ValueError("unknown engine")
    for name in roots:
        try:
            top = open_operator_dir(source_home, (*base, name), uid=None, gid=None, create=False)
        except FileNotFoundError:
            continue
        try:
            for rel, dirs, files, directory in os.fwalk(".", dir_fd=top, follow_symlinks=False):
                parts = Path(rel).parts
                if engine == "claude":
                    if not parts:
                        dirs[:] = [d for d in dirs if d == slug or (len(slug) > 200 and d.startswith(slug[:200]))]
                    else:
                        dirs.clear()
                    matches = [f for f in files if parts and f == session_id + ".jsonl"]
                else:
                    dirs[:] = [d for d in dirs if d.isdigit() and len(parts) < 3]
                    matches = [f for f in files if len(parts) == 3 and f.startswith("rollout-")
                               and f.endswith("-" + session_id + ".jsonl")]
                for filename in matches:
                    dest = parts
                    if engine == "claude" and source_cwd != target_cwd:
                        key = re.sub("[^a-zA-Z0-9]", "-", str(target_cwd))
                        if len(key) > 200:
                            raise ValueError("cannot safely relocate Claude transcript to a long path")
                        dest = (key,)
                    target, leaf = open_operator_parent(target_home, (*base, name, *dest, filename),
                                                        uid=operator.unix_uid, gid=operator.unix_gid, mode=0o700)
                    try:
                        return _copy(operator, directory, filename, target, leaf, engine, session_id,
                                     source_cwd, through_assistant, legacy)
                    finally:
                        os.close(target)
        finally:
            os.close(top)
    return False


def _copy(operator, directory, filename, target, leaf, engine, session_id, cwd, through_assistant, legacy):
    try:
        existing = os.stat(leaf, dir_fd=target, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        return stat.S_ISREG(existing.st_mode)
    source = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    temp = ".transfer-" + uuid4().hex
    with os.fdopen(source, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_uid != operator.unix_uid or before.st_nlink != 1:
            return False
        output = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=target)
        try:
            with os.fdopen(output, "wb") as sink:
                os.fchown(sink.fileno(), operator.unix_uid, operator.unix_gid)
                identity_seen = boundary_seen = False
                for index, line in enumerate(stream):
                    if engine == "codex" and index == 0:
                        row = json.loads(line)
                        meta = row.get("payload") or {}
                        if (row.get("type") != "session_meta" or meta.get("id") != session_id
                                or (legacy and meta.get("cwd") != str(cwd))):
                            return False
                        identity_seen = True
                    elif engine == "claude" and (not identity_seen or through_assistant):
                        row = json.loads(line)
                        if row.get("sessionId") == session_id and row.get("cwd") == str(cwd):
                            identity_seen = True
                        boundary_seen = bool(through_assistant and row.get("type") == "assistant"
                                             and row.get("uuid") == through_assistant)
                    sink.write(line)
                    if boundary_seen:
                        break
                after = os.fstat(stream.fileno())
                if (not identity_seen or (through_assistant and not boundary_seen)
                        or (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns)):
                    return False
                sink.flush()
                os.fsync(sink.fileno())
            try:
                os.link(temp, leaf, src_dir_fd=target, dst_dir_fd=target, follow_symlinks=False)
            except FileExistsError:
                return stat.S_ISREG(os.stat(leaf, dir_fd=target, follow_symlinks=False).st_mode)
            return True
        finally:
            os.unlink(temp, dir_fd=target)
