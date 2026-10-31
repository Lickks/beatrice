"""Publish native tool images without rewriting SDK events or widening file tickets.

Inline image data stays in the native event. Existing Team blobs are referenced,
never uploaded again. Local images are copied only on POSIX, using directory fds.
"""
from __future__ import annotations

import json
import logging
import os
import re
import stat
import uuid
from pathlib import Path
from typing import Any

log = logging.getLogger("awb.team.media")
MAX_IMAGE_BYTES = 30 * 1024 * 1024
MAX_EVENT_NODES = 4096
_PATH_KEYS = ("path", "savedPath", "image_path", "imagePath", "file_path", "output_path")
_IMAGE_TYPES = {"image", "imageView", "imageGeneration", "image_generation_call", "image_generation_end", "media"}
_EXT_MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
             ".gif": "image/gif", ".webp": "image/webp"}


def _inline(value: Any) -> bool:
    return isinstance(value, str) and (value.startswith("data:") or value.startswith(
        ("iVBOR", "/9j/", "UklGR", "R0lGOD")))


def _candidates(event: Any) -> list[tuple[str, str | None]]:
    """Only structured outputs, not prose, tool input, URLs or encoded images."""
    result: dict[str, str | None] = {}
    pending = [(event, False, False)]
    budget = MAX_EVENT_NODES
    while pending and budget:
        value, output, inline_tool = pending.pop()
        budget -= 1
        if isinstance(value, list):
            inline_tool = inline_tool or any(
                isinstance(v, dict) and v.get("type") == "image" and (
                    isinstance(v.get("data"), str) or isinstance(v.get("source"), dict)
                    and v["source"].get("type") == "base64") for v in value[:MAX_EVENT_NODES])
            pending.extend((v, output, inline_tool) for v in reversed(value[:MAX_EVENT_NODES]))
            continue
        if not isinstance(value, dict):
            continue
        kind = value.get("type")
        if kind in {"tool_use", "toolUse", "function_call"}:
            continue
        output = output or kind in _IMAGE_TYPES or kind == "tool_result"
        if value.get("isError") is True or value.get("ok") is False:
            continue
        paths = []
        inline_generation = kind in {"imageGeneration", "image_generation_call", "image_generation_end"} and _inline(value.get("result"))
        if output and not inline_generation:
            paths.extend(value.get(k) for k in _PATH_KEYS)
            if kind in {"imageGeneration", "image_generation_call", "image_generation_end"}:
                paths.append(value.get("result"))
            if isinstance(value.get("paths"), list):
                paths.extend(value["paths"][:MAX_EVENT_NODES])
        for path in paths:
            if not isinstance(path, str) or not path or len(path) > 4096 or _inline(path):
                continue
            if "\x00" in path or (re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", path) and not Path(path).is_absolute()):
                continue
            blob = value.get("blob_id")
            blob = blob if isinstance(blob, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", blob) else None
            if not inline_tool or blob:
                result[path] = blob or result.get(path)
        for key, child in value.items():
            if key in {"input", "arguments", "args", "source", "data", "env", "config", "headers"}:
                continue
            child_output = (output or key in {"tool_result", "toolResult", "output", "structuredContent", "attachments"}
                            or (key == "result" and kind in {"mcpToolCall", "dynamicToolCall"}))
            if key in {"text", "output", "result"} and child_output and isinstance(child, str) and len(child) <= 128 * 1024:
                try:
                    child = json.loads(child)
                except ValueError:
                    continue
            if isinstance(child, (dict, list)):
                pending.append((child, child_output, inline_tool))
    return list(result.items())


def _mime(data: bytes) -> tuple[str, str] | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", ".jpg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif", ".gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp", ".webp"
    return None


def _scope(op: Any, cwd: str, chat_id: str, chat_temp_dir: str) -> tuple[Path, Path, Path]:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", chat_id):
        raise ValueError("invalid chat id")
    root, work = Path(op.personal_root), Path(cwd)
    target = root / "tmp" / "chats" / chat_id
    if not root.is_absolute() or not work.is_absolute() or Path(chat_temp_dir) != target:
        raise ValueError("invalid chat media scope")
    if any(".." in p.parts for p in (root, work, target)):
        raise ValueError("parent traversal in media scope")
    work.relative_to(root / "workspaces")
    return root, work, target


def _open_directory(path: Path) -> int:
    """Anchor at filesystem root so even ancestors of personal_root cannot link."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(path.anchor, flags)
    try:
        for part in path.parts[1:]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def _ownership(fd: int, uid: int, gid: int, mode: int) -> None:
    # The common chown helpers deliberately swallow failures; publishing must fail closed.
    os.fchown(fd, uid, gid)
    os.fchmod(fd, mode)
    info = os.fstat(fd)
    if (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (uid, gid, mode):
        raise ValueError("chat media ownership mismatch")


def _copy(source: Path, root: Path, target: Path, uid: int, gid: int) -> tuple[str, str]:
    if os.name != "posix":
        raise ValueError("chat media copying requires POSIX no-follow support")
    parent = _open_directory(source.parent)
    try:
        fd = os.open(source.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    finally:
        os.close(parent)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("media must be a regular, non-linked file")
        if info.st_uid != uid or info.st_size > MAX_IMAGE_BYTES:
            raise ValueError("media owner or size rejected")
        with os.fdopen(os.dup(fd), "rb") as stream:
            data = stream.read(MAX_IMAGE_BYTES + 1)
        if len(data) > MAX_IMAGE_BYTES:
            raise ValueError("media exceeds image limit")
        kind = _mime(data)
        if kind is None:
            raise ValueError("media is not an allowed image")
    finally:
        os.close(fd)
    directory = _open_directory(root)
    name = uuid.uuid4().hex + kind[1]
    created = False
    try:
        for part in target.relative_to(root).parts:
            try:
                os.mkdir(part, 0o700, dir_fd=directory)
            except FileExistsError:
                pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
            _ownership(directory, uid, gid, 0o700)
        out = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        created = True
        try:
            _ownership(out, uid, gid, 0o600)
            with os.fdopen(os.dup(out), "wb") as stream:
                stream.write(data)
        finally:
            os.close(out)
    except BaseException:
        if created:
            os.unlink(name, dir_fd=directory)
        raise
    finally:
        os.close(directory)
    return str(target / name), kind[0]


def publish_media(event: dict[str, Any], *, op: Any, cwd: str, chat_id: str,
                  chat_temp_dir: str, published: set[str] | None = None) -> list[dict[str, Any]]:
    """Return separate control events; the caller sends them to its injected sink.

    ``path == ''`` with ``blob_id`` means reuse the existing Team attachment and
    do not perform a node file read. No uploader credentials or sink are retained.
    Rejected/unavailable files yield no success event and a reason-only warning.
    ``published`` is an optional caller-owned set scoped to one run; only successful
    source/blob references enter it, avoiding repeated reads on SDK item updates.
    """
    candidates = _candidates(event)
    if not candidates:
        return []
    try:
        root, work, target = _scope(op, cwd, chat_id, chat_temp_dir)
        uid, gid = int(op.unix_uid), int(op.unix_gid)
        if uid < 0 or gid < 0:
            raise ValueError("invalid operator identity")
    except (AttributeError, TypeError, ValueError):
        log.warning("team media rejected: invalid operator/chat scope")
        return []
    published_events = []
    for raw, blob in candidates:
        try:
            source = Path(raw)
            if ".." in source.parts:
                raise ValueError("parent traversal in media path")
            source = source if source.is_absolute() else work / source
            source.relative_to(work)
            key = json.dumps((chat_id, str(source), blob), ensure_ascii=True)
            if published is not None and key in published:
                continue
            if blob:
                mime = _EXT_MIME.get(source.suffix.lower())
                if not mime:
                    raise ValueError("unsupported blob image type")
                path = ""
            else:
                path, mime = _copy(source, root, target, uid, gid)
            published_event = {"type": "team_media", "source_path": raw, "path": path, "mime": mime,
                               **({"blob_id": blob} if blob else {})}
            published_events.append(published_event)
            if published is not None:
                published.add(key)
        except (OSError, ValueError) as error:
            log.warning("team media not published: %s", type(error).__name__)
    return published_events
