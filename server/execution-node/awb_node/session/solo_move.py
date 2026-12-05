"""Prepare an owned native transcript before changing a Solo session's project."""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
from pathlib import Path
from uuid import uuid4

from awb_common import fs_identity
from awb_common.ownership import open_operator_dir
from awb_common.resume_id import normalize_claude_resume_id, normalize_codex_resume_id
from awb_node.session.codex_host import codex_home_dir, find_unique_rollout_path
from awb_node.session.startup_resume import (
    _claude_live_sessions,
    _codex_loaded_threads,
    _codex_thread_is_inactive,
)
from awb_node.workspace import fs


class MoveUnavailable(RuntimeError):
    """The existing runtime or native history cannot safely be moved."""


@fs_identity.root_only
def _retire_runtime(operator, session, native_id, ccmgr, codex):
    if session["engine"] == "claude":
        if ccmgr is None:
            raise MoveUnavailable("Claude runtime unavailable")
        # The desktop closes its own runtime before requesting a move. A live
        # query here can belong to a different client: leave it and its work alone.
        if any(
            row.get("sessionId") == session["title"] or row.get("sdkSessionId") == native_id
            for row in _claude_live_sessions(operator, ccmgr)
        ):
            raise MoveUnavailable("Claude query is still live")
    else:
        if codex is None:
            raise MoveUnavailable("Codex runtime unavailable")
        if native_id in _codex_loaded_threads(operator, codex):
            if not _codex_thread_is_inactive(operator, codex, native_id):
                raise MoveUnavailable("Codex thread is active")
            codex.request(operator, "thread/archive", {"threadId": native_id}, timeout=5.0)
            if native_id in _codex_loaded_threads(operator, codex):
                raise MoveUnavailable("Codex thread is still live")


def prepare_native_history(
    operator, session, source: Path, target: Path, ccmgr, codex, *, verify_source_cwd: bool = False,
):
    engine = session["engine"]
    native_id = (
        normalize_claude_resume_id(session["resume_id"]) if engine == "claude"
        else normalize_codex_resume_id(session["resume_id"]) if engine == "codex"
        else None
    )
    if not native_id:
        raise MoveUnavailable("No native resume binding")

    if engine == "claude":
        _retire_runtime(operator, session, native_id, ccmgr, codex)
        _copy_claude_history(operator, native_id, source, target, verify_source_cwd=verify_source_cwd)
        return

    # The Codex rollout is operator-wide, so the same thread is resumed in
    # the new cwd. Check the persisted thread identity before committing.
    rollout = find_unique_rollout_path(codex_home_dir(operator.personal_root), native_id)
    if rollout is None:
        raise MoveUnavailable("Codex rollout is missing or ambiguous")
    first = fs.read_agent_transcript(
        str(rollout), agent="codex", home_dir=operator.home_dir, personal_root=operator.personal_root,
        offset=0, max_bytes=256 * 1024,
    )
    if not first:
        raise MoveUnavailable("Codex rollout cannot be read")
    row = json.loads(first["content"].partition("\n")[0])
    meta = row.get("payload") if isinstance(row, dict) and row.get("type") == "session_meta" else None
    if not isinstance(meta, dict) or meta.get("id") != native_id:
        raise MoveUnavailable("Codex rollout identity mismatch")
    if verify_source_cwd and meta.get("cwd") != str(source):
        raise MoveUnavailable("Codex rollout does not belong to the source workspace")
    _retire_runtime(operator, session, native_id, ccmgr, codex)


def _open_history(directory: int, filename: str, uid: int):
    fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    opened = os.fdopen(fd, "rb")
    info = os.fstat(opened.fileno())
    if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_nlink != 1:
        opened.close()
        raise MoveUnavailable("Invalid transcript")
    return opened


def _copy_claude_history(
    operator, native_id: str, source: Path, target: Path, *, verify_source_cwd: bool = False,
) -> None:
    source_key, target_key = (re.sub(r"[^a-zA-Z0-9]", "-", str(cwd)) for cwd in (source, target))
    if max(len(source_key), len(target_key)) > 200 or source_key == target_key:
        raise MoveUnavailable("Ambiguous Claude project key")
    home = Path(operator.home_dir)
    uid, gid = operator.unix_uid, operator.unix_gid
    base = (".xdt-server", "v1", "claude-home", "projects")
    filename = f"{native_id}.jsonl"
    source_dir = open_operator_dir(home, (*base, source_key), uid=None, gid=None, create=False)
    try:
        with _open_history(source_dir, filename, uid) as origin:
            # Only accept the main transcript of this exact native session.
            if not any(
                isinstance(row, dict) and row.get("sessionId") == native_id
                and (not verify_source_cwd or row.get("cwd") == str(source))
                for row in (json.loads(line) for line in origin if line.strip())
            ):
                raise MoveUnavailable("Claude transcript identity mismatch")
            origin.seek(0)
            target_dir = open_operator_dir(home, (*base, target_key), uid=uid, gid=gid, mode=0o700)
            try:
                _publish_claude_history(origin, target_dir, filename, uid, gid)
            finally:
                os.close(target_dir)
    finally:
        os.close(source_dir)


def _publish_claude_history(origin, target_dir: int, filename: str, uid: int, gid: int):
    try:
        previous = _open_history(target_dir, filename, uid)
    except FileNotFoundError:
        previous = None
    if previous:
        # A move back can encounter the snapshot left by the previous move.
        # A divergent destination is never overwritten.
        with previous:
            while block := previous.read(64 * 1024):
                if origin.read(len(block)) != block:
                    raise MoveUnavailable("Claude destination history diverged")
        origin.seek(0)

    temporary = f".move-{uuid4().hex}"
    before = os.fstat(origin.fileno())
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=target_dir)
    try:
        with os.fdopen(fd, "wb") as output:
            if os.fstat(output.fileno()).st_uid != uid or os.fstat(output.fileno()).st_gid != gid:
                os.fchown(output.fileno(), uid, gid)
            shutil.copyfileobj(origin, output)
            after = os.fstat(origin.fileno())
            if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                raise MoveUnavailable("Claude transcript changed while moving")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, filename, src_dir_fd=target_dir, dst_dir_fd=target_dir)
        os.fsync(target_dir)
    finally:
        try:
            os.unlink(temporary, dir_fd=target_dir)
        except FileNotFoundError:
            pass
