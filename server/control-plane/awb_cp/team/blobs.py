"""对象存储里的文件（键 ``team-blobs/<blob_id>``）：附件、上传的项目 zip、Skill 导入包。

- 桌面上传：``POST /team/v1/spaces/{space_id}/blobs``，请求体就是文件字节，
  文件名放 ``X-Filename``（URL 编码），类型放 ``Content-Type``；返回 blob 视图
- 桌面下载：``GET /team/v1/blobs/{blob_id}``（团队空间成员）
- 节点下载：``GET /team/node/v1/blobs/{blob_id}``（只验节点凭证，不看这个节点有没有运行要用它）
- 数字员工上传 / 下载附件走 MCP 工具（第 7 项），内部调 :func:`save_blob` / :func:`read_blob`
"""

from __future__ import annotations

import asyncio
import hashlib
from typing import Any
from urllib.parse import quote, unquote

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from awb_common.objectstore import ObjectNotFound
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


def blob_key(blob_id: str) -> str:
    if not blob_id or "/" in blob_id or ".." in blob_id:
        raise TeamNotFound("blob not found", "team_blob_not_found")
    return f"team-blobs/{blob_id}"


def read_blob(ctx: TeamContext, blob_id: str) -> bytes:
    try:
        return ctx.objects.get_bytes(blob_key(blob_id))
    except ObjectNotFound:
        raise TeamNotFound("blob not found", "team_blob_not_found") from None


def delete_blob_object(ctx: TeamContext, blob_id: str) -> None:
    ctx.objects.delete(blob_key(blob_id))


def _blob_response(ctx: TeamContext, blob_id: str, filename: str, content_type: str, size: int) -> StreamingResponse:
    key = blob_key(blob_id)
    try:
        ctx.objects.stat(key)
    except ObjectNotFound:
        raise TeamNotFound("blob not found", "team_blob_not_found") from None
    quoted = quote(filename)
    disposition = (f"attachment; filename*=utf-8''{quoted}" if quoted != filename
                   else f'attachment; filename="{filename}"')
    return StreamingResponse(ctx.objects.iter_bytes(key), media_type=content_type,
                             headers={"Content-Length": str(int(size)), "Content-Disposition": disposition})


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
    content_type = (content_type or "application/octet-stream")[:256]  # 列宽 256，截断后对象存储和库里一致
    ctx.objects.put_bytes(blob_key(blob_id), data, content_type=content_type)
    row = tm.TeamBlob(
        id=blob_id,
        space_id=space_id,
        filename=(filename or "file")[:512],
        content_type=content_type,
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
        # 先验成员、再看长度、最后才读 body：非成员和超大文件不用把整个 body 读进内存
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
        declared = request.headers.get("content-length", "")
        if declared.isdigit() and int(declared) > MAX_BLOB_BYTES:
            raise TeamError("file too large", "team_blob_too_large", status=413)
        data = await request.body()

        def store() -> dict[str, Any]:
            # 对象存储写 + sha256 都是阻塞活，放线程里跑，不占事件循环
            with ctx.session() as session:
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
                return blob_view(row)

        return ok(await asyncio.to_thread(store))

    @router.get("/v1/blobs/{blob_id}")
    def download_blob(blob_id: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = session.get(tm.TeamBlob, blob_id)
            if row is None:
                raise TeamNotFound("blob not found", "team_blob_not_found")
            require_member(session, row.space_id, user["id"])
            meta = (row.filename, row.content_type, row.size_bytes)
        return _blob_response(ctx, blob_id, *meta)

    @router.get("/node/v1/blobs/{blob_id}")
    def node_download_blob(blob_id: str, request: Request, authorization: str | None = Header(default=None)) -> Any:
        authenticate_node(ctx, request, authorization)
        with ctx.session() as session:
            row = session.get(tm.TeamBlob, blob_id)
            if row is None:
                raise TeamNotFound("blob not found", "team_blob_not_found")
            meta = (row.filename, row.content_type, row.size_bytes)
        return _blob_response(ctx, blob_id, *meta)
