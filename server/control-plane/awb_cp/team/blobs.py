"""控制面数据卷里的文件：附件、上传的项目 zip、Skill 导入包。

- 桌面上传：``POST /team/v1/spaces/{space_id}/blobs``，请求体就是文件字节，
  文件名放 ``X-Filename``（URL 编码），类型放 ``Content-Type``；返回 blob 视图
- 桌面下载：``GET /team/v1/blobs/{blob_id}``（团队空间成员）
- 节点下载：``GET /team/node/v1/blobs/{blob_id}``（节点凭证；只给有运行要用的节点，见 runs）
- 数字员工上传 / 下载附件走 MCP 工具（第 7 项），内部调 :func:`save_blob` / :func:`blob_path`
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any
from urllib.parse import unquote

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import (
    ACTOR_MEMBER,
    TeamContext,
    TeamError,
    TeamNotFound,
    authenticate_node,
    iso,
    new_id,
    ok,
    require_member,
    user_dependency,
)

#: 单个文件上限（项目 zip 也走这里）
MAX_BLOB_BYTES = 512 * 1024 * 1024


def blob_dir(ctx: TeamContext) -> Path:
    path = Path(ctx.data_dir) / "team-blobs"
    path.mkdir(parents=True, exist_ok=True)
    return path


def blob_path(ctx: TeamContext, blob_id: str) -> Path:
    if not blob_id or "/" in blob_id or ".." in blob_id:
        raise TeamNotFound("blob not found", "team_blob_not_found")
    return blob_dir(ctx) / blob_id


def blob_view(row: tm.TeamBlob) -> dict[str, Any]:
    return {
        "id": row.id,
        "space_id": row.space_id,
        "filename": row.filename,
        "content_type": row.content_type,
        "size_bytes": int(row.size_bytes),
        "sha256": row.sha256,
        "created_at": row.created_at,
    }


def save_blob(
    session: Session,
    ctx: TeamContext,
    *,
    space_id: str,
    filename: str,
    content_type: str,
    data: bytes,
    created_by_type: str,
    created_by_id: str,
) -> tm.TeamBlob:
    if len(data) > MAX_BLOB_BYTES:
        raise TeamError("file too large", "team_blob_too_large", status=413)
    blob_id = new_id("tblob")
    path = blob_path(ctx, blob_id)
    tmp = path.with_suffix(".part")
    tmp.write_bytes(data)
    tmp.replace(path)
    row = tm.TeamBlob(
        id=blob_id,
        space_id=space_id,
        filename=(filename or "file")[:512],
        content_type=content_type or "application/octet-stream",
        size_bytes=len(data),
        sha256=hashlib.sha256(data).hexdigest(),
        created_by_type=created_by_type,
        created_by_id=created_by_id,
        created_at=iso(),
    )
    session.add(row)
    return row


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    @router.post("/v1/spaces/{space_id}/blobs")
    async def upload_blob(
        space_id: str,
        request: Request,
        x_filename: str | None = Header(default=None),
        content_type: str | None = Header(default=None),
        user: dict[str, Any] = Depends(current_user),
    ) -> Any:
        data = await request.body()
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            row = save_blob(
                session,
                ctx,
                space_id=space_id,
                filename=unquote(x_filename or "file"),
                content_type=content_type or "application/octet-stream",
                data=data,
                created_by_type=ACTOR_MEMBER,
                created_by_id=user["id"],
            )
            return ok(blob_view(row))

    @router.get("/v1/blobs/{blob_id}")
    def download_blob(blob_id: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = session.get(tm.TeamBlob, blob_id)
            if row is None:
                raise TeamNotFound("blob not found", "team_blob_not_found")
            require_member(session, row.space_id, user["id"])
            filename, content_type = row.filename, row.content_type
        return FileResponse(blob_path(ctx, blob_id), media_type=content_type, filename=filename)

    @router.get("/node/v1/blobs/{blob_id}")
    def node_download_blob(blob_id: str, request: Request, authorization: str | None = Header(default=None)) -> Any:
        authenticate_node(ctx, request, authorization)
        with ctx.session() as session:
            row = session.get(tm.TeamBlob, blob_id)
            if row is None:
                raise TeamNotFound("blob not found", "team_blob_not_found")
            filename, content_type = row.filename, row.content_type
        return FileResponse(blob_path(ctx, blob_id), media_type=content_type, filename=filename)
