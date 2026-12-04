from __future__ import annotations

import asyncio
import base64
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_common.auth import AuthContext
from awb_node.rpc import RpcError
from awb_node.team import employee_files
from awb_node.workspace.fs import FsError, fs_stream_to_file


def test_employee_home_file_selection_excludes_protected_entries_and_aliases(tmp_path):
    home = tmp_path / "team-home"
    (home / ".ssh").mkdir(parents=True)
    (home / ".ssh/private").write_text("private")
    (home / "report.txt").write_text("public")
    (home / "alias.txt").symlink_to(home / "report.txt")
    (home / "hidden-link").symlink_to(home / ".ssh", target_is_directory=True)
    (tmp_path / "private-chat.txt").write_text("chat")
    (home / "out-of-root").symlink_to(tmp_path / "private-chat.txt")
    op = SimpleNamespace(personal_root=str(tmp_path), unix_uid=os.getuid(), unix_gid=os.getgid())
    ctx = AuthContext(kind="operator", operator=op, actor_id="member")
    with pytest.raises(RpcError, match="full employee workspace access"):
        employee_files.selection(ctx, {"area": "home"}, listing=True)
    ctx.workspace_shared_home = True
    scope = employee_files.selection(ctx, {"area": "home"}, listing=True)
    entries = employee_files.local_read(None, ctx, scope, "list")["entries"]
    assert ".ssh" not in {entry["name"] for entry in entries}
    assert employee_files.local_read(None, ctx, {**scope, "path": "alias.txt"}, "read")["content"] == "public"
    with pytest.raises(RpcError, match="not part of shared HOME"):
        employee_files.local_read(None, ctx, {**scope, "path": "hidden-link/private"}, "read")
    with pytest.raises(FsError, match="escapes personal root"):
        employee_files.local_read(None, ctx, {**scope, "path": "out-of-root"}, "download")


def test_employee_upload_uses_pinned_directories(tmp_path: Path):
    work, private = tmp_path / "work", tmp_path / "private"
    work.mkdir()
    private.mkdir()
    (private / "unchanged").write_bytes(b"private")
    (work / "in").symlink_to(private, target_is_directory=True)

    async def chunks():
        yield b"file"

    with pytest.raises(FsError):
        asyncio.run(fs_stream_to_file(work, "in/unchanged", chunks(), follow_symlinks=False))
    assert (private / "unchanged").read_bytes() == b"private"
    assert asyncio.run(fs_stream_to_file(work, "public", chunks(), follow_symlinks=False)) == 4
    assert (work / "public").read_bytes() == b"file"


def test_employee_ssh_transfers_use_existing_chunk_protocol():
    seen = []
    remote = {"area": "ssh", "ssh_host": "test", "workspace": "", "path": "/allowed/report.bin"}

    class Router:
        def ssh_fs_stat(self, _ctx, args):
            assert args == {"host": "test", "path": "/allowed/report.bin"}
            return {"type": "file", "size": 3}

        def ssh_fs_read_chunk(self, _ctx, args):
            assert args["offset"] == 0 and args["length"] == 3
            return {"data_b64": base64.b64encode(b"bin").decode("ascii"), "eof": True}

        def ssh_fs_write_chunk(self, _ctx, args):
            seen.append((args["offset"], base64.b64decode(args["data_b64"]), args["last"]))

    class Body:
        async def read(self, size):
            assert size == 3
            return b"bin"

    router = Router()
    stream, size, name = employee_files.ssh_read(router, None, remote, "download")
    assert (b"".join(stream), size, name) == (b"bin", 3, "report.bin")
    assert asyncio.run(employee_files.ssh_upload(router, None, remote, Body(), 3))["size"] == 3
    assert seen == [(0, b"bin", False), (3, b"", True)]
