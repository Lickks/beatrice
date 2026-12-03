"""「在 GitLab 上新建」项目仓库：用团队空间的 GitLab 连接，在连接设好的组（``repo_namespace``）下建私有仓库，
默认分支 ``main`` 设为受保护（只有 Maintainer 能推、能合），数字员工只推自己的任务分支、经合并请求进主线。

上传的文件夹（zip）作为第一次提交，用 GitLab 提交接口分批写入；没上传就建一个带 README 的仓库（worktree 要有提交才能开分支）。
建好后资源存成普通 Git 资源 ``{"source": "git", "git_url"}``。中途失败把建了一半的仓库删掉。
"""

from __future__ import annotations

import base64
import stat
import tempfile
import re
import zipfile
from contextlib import closing, contextmanager
from typing import Any, Iterator
from urllib.parse import quote

from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_common import json_codec
from awb_common.team_attachments import MAX_BLOB_BYTES
from awb_cp.team.blobs import blob_key
from awb_cp.team import models as tm
from awb_cp.team import vcs
from awb_cp.team.core import TeamConflict, TeamContext, TeamError, TeamNotFound, after_rollback
from awb_common.objectstore import ObjectNotFound

#: 一次提交请求最多带多少字节的文件内容（base64 前），GitLab 默认请求体上限远大于这个
BATCH_BYTES = 20 * 1024 * 1024
BATCH_FILES = 500


def repo_connection(session: Session, space_id: str) -> tm.TeamVcsConnection:
    """空间里设了「新建仓库的组」的那个 GitLab 连接（多个时取最早连的）。"""
    conn = session.scalar(select(tm.TeamVcsConnection).where(
        tm.TeamVcsConnection.space_id == space_id, tm.TeamVcsConnection.repo_namespace != "")
        .order_by(tm.TeamVcsConnection.created_at).limit(1))
    if conn is None:
        raise TeamError("connect GitLab in the team space settings and choose the group for new repositories first",
                        "team_gitlab_repo_not_configured")
    return conn


def resolve_namespace(instance_url: str, token: str, path: str) -> str:
    """组（或个人命名空间）路径 → GitLab 认的 full_path；令牌看不到就报错。"""
    path = (path or "").strip().strip("/")
    if not path:
        return ""
    try:
        data = vcs.gitlab_request(instance_url, token, "GET", f"/namespaces/{quote(path, safe='')}")
    except vcs.GitLabHTTPError as error:
        if error.http_status == 404:
            raise TeamError(f"GitLab group {path!r} not found, or the connection's account cannot see it",
                            "team_gitlab_namespace_not_found") from error
        raise
    return str((data or {}).get("full_path") or path)


def repo_path(name: str) -> str:
    """GitLab 仓库路径只认 ASCII：字母数字 . _ -，其余换成 -。中文名换完是空的就让调用方另给。"""
    return re.sub(r"[^a-z0-9._-]+", "-", name.strip().lower()).strip("-._")[:100]


ZIP_TOTAL_BYTES = 2 * 1024**3


def _zip_too_large() -> TeamError:
    return TeamError("the uploaded folder exceeds its file or total size limit", "team_project_file_too_large",
                     status=413)


@contextmanager
def open_project_zip(ctx: TeamContext, blob_id: str) -> Iterator[zipfile.ZipFile]:
    """Make the compressed object seekable on disk without keeping it in RAM."""
    try:
        key = blob_key(blob_id)
        expected = ctx.objects.stat(key).size
        if expected > MAX_BLOB_BYTES:
            raise _zip_too_large()
        with tempfile.TemporaryFile() as spool:
            size = 0
            with closing(ctx.objects.iter_bytes(key)) as source:
                for chunk in source:
                    size += len(chunk)
                    if size > expected:
                        raise TeamError("the uploaded ZIP changed while reading", "team_invalid")
                    spool.write(chunk)
            if size != expected:
                raise TeamError("the uploaded ZIP is incomplete", "team_invalid")
            with zipfile.ZipFile(spool) as archive:
                yield archive
    except ObjectNotFound:
        raise TeamNotFound("uploaded ZIP not found", "team_blob_not_found") from None
    except (zipfile.BadZipFile, NotImplementedError) as error:
        raise TeamError("the uploaded folder is not a valid ZIP archive", "team_invalid") from error


def zip_entries(archive: zipfile.ZipFile, *, file_limit: int = MAX_BLOB_BYTES,
                total_limit: int = ZIP_TOTAL_BYTES) -> list[tuple[str, zipfile.ZipInfo]]:
    entries = []
    names: set[str] = set()
    total = 0
    for info in archive.infolist():
        name = info.filename.replace("\\", "/")
        if info.is_dir() or not name:
            continue
        parts = name.split("/")
        if (any(part in ("", ".", "..") for part in parts) or "\x00" in name or ":" in parts[0]
                or stat.S_ISLNK(info.external_attr >> 16) or info.flag_bits & 1 or name in names):
            raise TeamError(f"invalid or duplicate path in the uploaded ZIP: {name}", "team_invalid")
        names.add(name)
        total += info.file_size
        if info.file_size > file_limit or total > total_limit:
            raise _zip_too_large()
        entries.append((name, info))
    return entries


def _batches(files: list[tuple[str, zipfile.ZipInfo]]) -> Iterator[list[tuple[str, zipfile.ZipInfo]]]:
    batch = []
    size = 0
    for item in files:
        if batch and (size + item[1].file_size > BATCH_BYTES or len(batch) >= BATCH_FILES):
            yield batch
            batch, size = [], 0
        batch.append(item)
        size += item[1].file_size
    if batch:
        yield batch


def _send_batch(url: str, token: str, pid: int, archive: zipfile.ZipFile,
                batch: list[tuple[str, zipfile.ZipInfo]], message: str) -> None:
    with tempfile.TemporaryFile() as body:
        head = json_codec.dump_bytes({"branch": "main", "commit_message": message})
        body.write(head[:-1] + b',"actions":[')
        for index, (path, info) in enumerate(batch):
            item = json_codec.dump_bytes({"action": "create", "file_path": path, "encoding": "base64"})
            body.write((b"," if index else b"") + item[:-1] + b',"content":"')
            with archive.open(info) as data:
                # A multiple of three avoids Base64 padding between blocks.
                for chunk in iter(lambda: data.read(3 * 64 * 1024), b""):
                    body.write(base64.b64encode(chunk))
            body.write(b'"}')
        body.write(b"]}")
        body.seek(0)
        vcs.gitlab_request(url, token, "POST", f"/projects/{pid}/repository/commits", body)


def create_repo(session: Session, conn: tm.TeamVcsConnection, *, name: str, path: str,
                archive: zipfile.ZipFile | None) -> dict[str, Any]:
    """建仓库 → ``{"git_url", "web_url"}``。``files`` 为 None / 空时建带 README 的空仓库。"""
    files = zip_entries(archive) if archive is not None else []
    url, token = conn.instance_url, conn.access_token
    namespace = vcs.gitlab_request(url, token, "GET", f"/namespaces/{quote(conn.repo_namespace, safe='')}")
    try:
        project = vcs.gitlab_request(url, token, "POST", "/projects", {
            "name": name, "path": path, "namespace_id": (namespace or {}).get("id"), "visibility": "private",
            "default_branch": "main", "initialize_with_readme": not files})
    except vcs.GitLabHTTPError as error:
        if error.http_status == 400 and "taken" in error.message:
            raise TeamConflict(f"a repository named {path!r} already exists in {conn.repo_namespace}",
                               "team_gitlab_repo_exists") from error
        raise
    pid = project["id"]
    try:
        if archive is not None:
            for i, batch in enumerate(_batches(files)):
                _send_batch(url, token, pid, archive, batch, "Initial upload" if i == 0 else f"Initial upload (part {i + 1})")
        try:  # 实例默认可能已按自己的规则保护了 main：先拆掉再按我们的规则保护
            vcs.gitlab_request(url, token, "DELETE", f"/projects/{pid}/protected_branches/main")
        except vcs.GitLabHTTPError as error:
            if error.http_status != 404:
                raise
        vcs.gitlab_request(url, token, "POST", f"/projects/{pid}/protected_branches",
                           {"name": "main", "push_access_level": 40, "merge_access_level": 40})
    except Exception:
        _delete_repo(url, token, pid)
        raise
    after_rollback(session, lambda: _delete_repo(url, token, pid))
    return {"git_url": str(project.get("http_url_to_repo") or ""), "web_url": str(project.get("web_url") or "")}



def _delete_repo(url: str, token: str, pid: int) -> None:
    try:
        vcs.gitlab_request(url, token, "DELETE", f"/projects/{pid}")
    except Exception:  # noqa: BLE001 - preserve the original import or transaction error
        pass
