"""Authorized employee file access, using the worksite ticket's live scope."""
from __future__ import annotations

import base64
import os
import stat
from pathlib import Path
from typing import Any

from awb_common import fs_identity
from awb_common.team_employee_files import file_scope, public_home_entry
from awb_common.team_runtime import employee_shared_home, prepare_employee_shared_home
from awb_node.rpc import RpcError
from awb_node.team.chat_files import chat_file_target, open_chat_file
from awb_node.workspace.fs import resolve_under


CHUNK_BYTES = 64 * 1024
TEXT_BYTES = 256 * 1024


def selection(ctx, args: dict[str, Any], *, listing: bool = False) -> dict[str, str]:
    if not ctx.actor_id or ctx.operator is None:
        raise RpcError("employee workspace ticket required", "auth_workspace_scope", 403)
    try:
        scope = file_scope(args, listing=listing)
    except ValueError as error:
        raise RpcError(str(error), "bad_params") from error
    if scope["area"] == "home" and not ctx.workspace_shared_home:
        raise RpcError("full employee workspace access required to open shared HOME", "auth_workspace_scope", 403)
    if scope["area"] == "ssh" and ctx.workspace_ssh_denied:
        raise RpcError("SSH is outside the employee workspace scope", "auth_workspace_scope", 403)
    return scope


def local_root(router, ctx, scope: dict[str, str]) -> Path:
    if scope["area"] == "home":
        root = employee_shared_home(Path(ctx.operator.personal_root))
        if not root.exists():
            root = prepare_employee_shared_home(ctx.operator)
        if not root.is_dir() or root.resolve() != root:
            raise RpcError("invalid shared HOME directory", "fs_path_escape", 403)
        return root
    return router._workspace_root(ctx, {"workspace": scope["workspace"]})


def canonical_path(root: Path, scope: dict[str, str], ctx) -> str:
    """Resolve in-tree links before any no-follow opens and protect HOME aliases."""
    target = resolve_under(root, scope["path"], personal_root=ctx.operator.personal_root)
    parts = target.relative_to(root).parts
    if scope["area"] == "home" and parts and not public_home_entry(parts[0]):
        raise RpcError("this directory is not part of shared HOME", "auth_workspace_scope", 403)
    return "/".join(parts)


def pinned_list(root: Path, path: str, ctx, *, public_home: bool) -> dict[str, Any]:
    target = chat_file_target(root, path)
    uid, gid = ctx.operator.unix_uid, ctx.operator.unix_gid
    flags = getattr(os, "O_PATH", os.O_RDONLY) | os.O_DIRECTORY | os.O_NOFOLLOW
    with fs_identity.as_operator(uid, gid):
        fd = os.open(target.anchor, flags)
        try:
            for component in target.parts[1:]:
                child = os.open(component, flags, dir_fd=fd)
                os.close(fd)
                fd = child
            directory = os.open(".", os.O_RDONLY | os.O_DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = directory
            entries = []
            with os.scandir(fd) as entries_on_disk:
                for entry in sorted(entries_on_disk, key=lambda item: item.name.casefold()):
                    if public_home and target == root and not public_home_entry(entry.name):
                        continue
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except FileNotFoundError:
                        continue
                    kind = "directory" if stat.S_ISDIR(info.st_mode) else "file" if stat.S_ISREG(info.st_mode) else "link"
                    entries.append({"name": entry.name, "type": kind, "size": info.st_size, "mtime": info.st_mtime})
            return {"path": path or ".", "entries": entries}
        finally:
            os.close(fd)


def local_read(router, ctx, scope: dict[str, str], operation: str):
    root = local_root(router, ctx, scope)
    path = canonical_path(root, scope, ctx)
    if operation == "list":
        return pinned_list(root, path, ctx, public_home=scope["area"] == "home")
    with fs_identity.as_operator(ctx.operator.unix_uid, ctx.operator.unix_gid):
        stream, length, name = open_chat_file(root, path, owner_uid=ctx.operator.unix_uid)
    if operation == "download":
        return stream, length, name
    with stream:
        if length > TEXT_BYTES:
            raise RpcError("file is too large for text read; use employee_file_download", "fs_too_large", 413)
        data = stream.read(TEXT_BYTES + 1)
        if len(data) > TEXT_BYTES:
            raise RpcError("file is too large for text read; use employee_file_download", "fs_too_large", 413)
        try:
            return {"path": path, "content": data.decode("utf-8")}
        except UnicodeDecodeError as error:
            raise RpcError("binary file; use employee_file_download", "fs_binary_file") from error


def ssh_read(router, ctx, scope: dict[str, str], operation: str):
    path = scope["path"]
    remote = {"host": scope["ssh_host"], "path": path}
    if operation == "list":
        return router.ssh_fs_list(ctx, remote)
    if operation == "read":
        return router.ssh_fs_read(ctx, {**remote, "max_bytes": TEXT_BYTES})
    info = router.ssh_fs_stat(ctx, remote)
    if info.get("type") != "file" or type(info.get("size")) is not int or info["size"] < 0:
        raise RpcError("remote path is not a regular file", "fs_not_file")
    size = info["size"]

    def chunks():
        offset = 0
        while offset < size:
            result = router.ssh_fs_read_chunk(ctx, {
                **remote, "offset": offset, "length": min(CHUNK_BYTES, size - offset),
            })
            data = base64.b64decode(result.get("data_b64", ""), validate=True)
            if not data or offset + len(data) > size:
                raise OSError("remote file changed during download")
            offset += len(data)
            yield data

    return chunks(), size, Path(path).name


async def ssh_upload(router, ctx, scope: dict[str, str], source, size: int) -> dict[str, Any]:
    import asyncio

    remote = {"host": scope["ssh_host"], "path": scope["path"]}
    offset = 0
    while offset < size:
        part = await source.read(min(CHUNK_BYTES, size - offset))
        if not part:
            raise RpcError("upload ended before the declared size", "fs_upload_incomplete")
        await asyncio.to_thread(router.ssh_fs_write_chunk, ctx, {
            **remote, "data_b64": base64.b64encode(part).decode("ascii"), "offset": offset, "last": False,
        })
        offset += len(part)
    await asyncio.to_thread(router.ssh_fs_write_chunk, ctx, {**remote, "data_b64": "", "offset": offset, "last": True})
    return {"path": scope["path"], "size": offset}
