"""对象存储里的文件（键 ``team-blobs/<blob_id>``）：附件、上传的项目 zip、Skill 导入包。

- 桌面上传：``POST /team/v1/spaces/{space_id}/blobs``，请求体就是文件字节，
  文件名放 ``X-Filename``（URL 编码），类型放 ``Content-Type``；返回 blob 视图
- 桌面下载：``GET /team/v1/blobs/{blob_id}``（团队空间成员）
- 产物小图：``GET /team/v1/blobs/{blob_id}/thumbnail``（同源附件权限）
- 节点下载：``GET /team/node/v1/blobs/{blob_id}``（节点验证，通过 run_id 可限定到一次运行）
- 数字员工本地上传：MCP 将文件流经节点转发至 ``POST /team/node/v1/attachments``（运行令牌验证）
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
from typing import Any, Callable, Iterator
from urllib.parse import quote, unquote

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import Response, StreamingResponse
from sqlalchemy import select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect
from starlette.types import Message, Receive, Scope, Send

from awb_common.admin import platform_settings
from awb_common.objectstore import ObjectNotFound
from awb_cp.client_release import ClientReleaseError, _UploadReader
from awb_cp.team import image_thumbnails, models as tm, project_access as access
from awb_cp.team.image_metadata import IMAGE_HEADER_LIMIT, image_size, may_have_image_header
from awb_cp.team.core import (
    ACTOR_MEMBER,
    ROLE_GUEST,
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

log = logging.getLogger(__name__)

#: 单个文件上限（项目 zip 也走这里）
MAX_BLOB_BYTES = 512 * 1024 * 1024


class _BlobUploadReader(_UploadReader):
    def __init__(self, stream: Any, loop: asyncio.AbstractEventLoop, limit: int, *, capture_image: bool):
        super().__init__(stream, loop, limit, allow_empty=True)
        self.header = bytearray()
        self.capture_image = capture_image

    def read(self, n: int = -1) -> bytes:
        data = super().read(n)
        remaining = IMAGE_HEADER_LIMIT - len(self.header)
        if self.capture_image and remaining > 0:
            self.header.extend(data[:remaining])
        return data


class _RequestBodyStream:
    """把 Starlette 的 ``request.stream()``（async generator）适配成 ``await read(n)``，
    好让 :class:`_UploadReader` 在 worker 线程里按块向事件循环要数据。"""

    def __init__(self, stream: Any):
        self._stream = stream
        self._buffer = bytearray()

    async def read(self, n: int = -1) -> bytes:
        while n < 0 or len(self._buffer) < n:
            try:
                chunk = await self._stream.__anext__()
            except StopAsyncIteration:
                break
            self._buffer.extend(chunk)
        if n < 0:
            out = bytes(self._buffer)
            self._buffer.clear()
            return out
        out = bytes(self._buffer[:n])
        del self._buffer[:n]
        return out


def blob_key(blob_id: str) -> str:
    if not blob_id or "/" in blob_id or ".." in blob_id:
        raise TeamNotFound("blob not found", "team_blob_not_found")
    return f"team-blobs/{blob_id}"


def read_blob(ctx: TeamContext, blob_id: str) -> bytes:
    key = blob_key(blob_id)
    try:
        # Whole-file consumers keep the non-chat size budget.
        if ctx.objects.stat(key).size > MAX_BLOB_BYTES:
            raise TeamError("file too large", "team_blob_too_large", status=413)
        return ctx.objects.get_bytes(key)
    except ObjectNotFound:
        raise TeamNotFound("blob not found", "team_blob_not_found") from None


def delete_blob_object(ctx: TeamContext, blob_id: str) -> None:
    key = blob_key(blob_id)
    with image_thumbnails.thumbnail_lock(blob_id):
        ctx.objects.delete(key)
        ctx.objects.delete(image_thumbnails.thumbnail_key(blob_id))


def _member_blob(session: Session, blob_id: str, user_id: str) -> tm.TeamBlob:
    row = session.get(tm.TeamBlob, blob_id)
    if row is None:
        raise TeamNotFound("blob not found", "team_blob_not_found")
    membership = session.get(tm.TeamMember, (row.space_id, user_id))
    if membership and membership.role == ROLE_GUEST:
        from awb_cp.team.guests import can_access_project

        A, I = tm.TeamAttachment, tm.TeamIssue
        linked = set(session.scalars(select(I.project_id).join(A, A.issue_id == I.id)
                                     .where(A.blob_id == row.id, I.space_id == row.space_id)))
        project_ids = linked | access.blob_projects(session, row)
        run = session.get(tm.TeamRun, row.run_id) if row.run_id else None
        if linked and None not in linked and not (row.run_id and (not run or run.chat_id)) and all(
                (project := session.get(tm.TeamProject, project_id)) is not None
                and can_access_project(session, membership, project) for project_id in project_ids):
            return row
        raise TeamNotFound("blob not found", "team_blob_not_found")
    require_member(session, row.space_id, user_id)
    if not access.allows_blob(session, row, access.member(user_id), chat_user_id=user_id):
        raise TeamNotFound("blob not found", "team_blob_not_found")
    return row


class _DownloadPeerClosed(Exception):
    pass


class FileDownload(StreamingResponse):
    def __init__(self, content: Iterator[bytes], *, close: Callable[[], None] | None = None, **options: Any) -> None:
        self.close_source = close
        def read():
            try:
                yield from content
            except OSError as error:
                # Keep source failures distinct from a closed response socket.
                raise RuntimeError("team file could not be read") from error

        super().__init__(read(), **options)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        async def send_file(message: Message) -> None:
            try:
                await send(message)
            except OSError:
                raise _DownloadPeerClosed() from None

        try:
            if await Request(scope, receive).is_disconnected():
                await Response(status_code=499)(scope, receive, send_file)
            else:
                await super().__call__(scope, receive, send_file)
        except _DownloadPeerClosed:
            log.debug("team file download canceled by the client")
        finally:
            if self.close_source is not None:
                self.close_source()


def blob_file_response(ctx: TeamContext, blob_id: str, filename: str, content_type: str, size: int) -> StreamingResponse:
    key = blob_key(blob_id)
    try:
        ctx.objects.stat(key)
    except ObjectNotFound:
        raise TeamNotFound("blob not found", "team_blob_not_found") from None
    quoted = quote(filename)
    disposition = (f"attachment; filename*=utf-8''{quoted}" if quoted != filename
                   else f'attachment; filename="{filename}"')
    return FileDownload(ctx.objects.iter_bytes(key), media_type=content_type,
                        headers={"Content-Length": str(int(size)), "Content-Disposition": disposition})


def blob_view(row: tm.TeamBlob) -> dict[str, Any]:
    return {
        "id": row.id,
        "space_id": row.space_id,
        "filename": row.filename,
        "content_type": row.content_type,
        "size_bytes": int(row.size_bytes),
        "image_width": row.image_width,
        "image_height": row.image_height,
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
    run_id: str | None = None,
) -> tm.TeamBlob:
    if len(data) > MAX_BLOB_BYTES:
        raise TeamError("file too large", "team_blob_too_large", status=413)
    blob_id = new_id("tblob")
    filename = filename or "file"
    content_type = (content_type or "application/octet-stream")[:256]  # 列宽 256，截断后对象存储和库里一致
    ctx.objects.put_bytes(blob_key(blob_id), data, content_type=content_type)
    width, height = image_size(data) if may_have_image_header(filename, content_type) else (None, None)
    row = tm.TeamBlob(
        id=blob_id,
        space_id=space_id,
        filename=filename[:512],
        content_type=content_type,
        size_bytes=len(data),
        image_width=width,
        image_height=height,
        sha256=hashlib.sha256(data).hexdigest(),
        created_by_type=created_by_type,
        created_by_id=created_by_id,
        run_id=run_id,
        created_at=iso(),
    )
    session.add(row)
    return row


async def store_blob_stream(ctx: TeamContext, request: Request, *, space_id: str, filename: str,
                            content_type: str, limit: int, persist: Callable[[Session, tm.TeamBlob], Any]) -> Any:
    """Stream a verified upload to object storage and publish its metadata only after a complete write."""
    declared = request.headers.get("content-length", "")
    if declared and (len(declared) > 20 or not declared.isascii() or not declared.isdecimal()):
        raise TeamError("invalid Content-Length", "team_blob_invalid", status=400)
    size = int(declared) if declared else None
    if size is not None and size > limit:
        raise TeamError("file too large", "team_blob_too_large", status=413)
    blob_id = new_id("tblob")
    key = blob_key(blob_id)
    reader = _BlobUploadReader(_RequestBodyStream(request.stream()), asyncio.get_running_loop(), limit,
                               capture_image=may_have_image_header(filename, content_type))

    def store() -> Any:
        try:
            ctx.objects.put_stream(key, reader, content_type=content_type)
            if size is not None and size != reader.size:
                raise TeamError("incomplete upload", "team_blob_invalid", status=400)
            width, height = image_size(bytes(reader.header))
            with ctx.session() as session:
                row = tm.TeamBlob(
                    id=blob_id, space_id=space_id, filename=filename, content_type=content_type,
                    size_bytes=reader.size, image_width=width, image_height=height,
                    sha256=reader.digest.hexdigest(), created_at=iso(),
                )
                return persist(session, row)
        except Exception as error:
            try:
                ctx.objects.delete(key)
            except Exception:
                log.exception("failed to clean up team blob %s", blob_id)
            if isinstance(error, ClientReleaseError):
                if error.code == "file_too_large":
                    raise TeamError("file too large", "team_blob_too_large", status=413) from error
                raise TeamError("invalid upload", "team_blob_invalid", status=400) from error
            if isinstance(error, ClientDisconnect):
                raise TeamError("upload cancelled", "team_upload_cancelled", status=499) from None
            raise

    return await asyncio.to_thread(store)


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    @router.get("/v1/spaces/{space_id}/blobs/upload-limit")
    def chat_upload_limit(space_id: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
        return ok({"max_bytes": platform_settings.upload_max_bytes()})

    @router.post("/v1/spaces/{space_id}/blobs")
    async def upload_blob(
        space_id: str,
        request: Request,
        x_filename: str | None = Header(default=None),
        x_guest_comment: str | None = Header(default=None, max_length=64),
        x_team_chat_attachment: bool = Header(default=False),
        content_type: str | None = Header(default=None),
        user: dict[str, Any] = Depends(current_user),
    ) -> Any:
        # 先验成员、再看长度，最后才边收边算大小和 sha256：分块上传也不再有「先收完再判」的窗口。
        from awb_cp.team.guests import attachment_target

        with ctx.session() as session:
            if x_guest_comment:
                attachment_target(session, space_id, user["id"], x_guest_comment)
            else:
                require_member(session, space_id, user["id"])
        limit = MAX_BLOB_BYTES
        if x_team_chat_attachment and not x_guest_comment:
            limit = await run_in_threadpool(platform_settings.upload_max_bytes)
        filename = unquote(x_filename or "file")[:512]
        content = (content_type or "application/octet-stream")[:256]

        def persist(session: Session, row: tm.TeamBlob) -> Any:
            row.created_by_type = ACTOR_MEMBER
            row.created_by_id = user["id"]
            session.add(row)
            if x_guest_comment:
                from awb_cp.team import comments
                from awb_cp.team.core import publish

                issue, comment = attachment_target(session, space_id, user["id"], x_guest_comment, lock=True)
                row.project_id = issue.project_id
                session.add(tm.TeamAttachment(
                    id=new_id("tatt"), space_id=space_id, blob_id=row.id, issue_id=issue.id, comment_id=comment.id,
                    uploader_type=ACTOR_MEMBER, uploader_id=user["id"], filename=filename, content_type=content,
                    size_bytes=row.size_bytes, image_width=row.image_width, image_height=row.image_height, created_at=iso(),
                ))
                comment.revision += 1
                comment.updated_at = iso()
                comments._touch_issue(issue)
                session.flush()
                publish(session, "comment:updated", comments._payload(session, comment, issue),
                        space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return blob_view(row)

        return ok(await store_blob_stream(ctx, request, space_id=space_id, filename=filename, content_type=content,
                                          limit=limit, persist=persist))

    @router.get("/v1/blobs/{blob_id}")
    def download_blob(blob_id: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = _member_blob(session, blob_id, user["id"])
            meta = (row.filename, row.content_type, row.size_bytes)
        return blob_file_response(ctx, blob_id, *meta)

    @router.get("/v1/blobs/{blob_id}/metadata")
    def blob_metadata(blob_id: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = _member_blob(session, blob_id, user["id"])
            return ok({
                "blob_id": row.id, "filename": row.filename, "content_type": row.content_type,
                "size_bytes": int(row.size_bytes),
            })

    @router.get("/v1/blobs/{blob_id}/thumbnail")
    async def download_thumbnail(blob_id: str, user: dict[str, Any] = Depends(current_user)) -> Response:
        def eligible() -> bool:
            with ctx.session() as session:
                row = _member_blob(session, blob_id, user["id"])
                return image_thumbnails.candidate(row.filename, row.content_type, row.size_bytes,
                                                  row.image_width, row.image_height)

        thumbnail = None
        if await run_in_threadpool(eligible):
            try:
                thumbnail = await asyncio.get_running_loop().run_in_executor(
                    image_thumbnails.WORKERS, image_thumbnails.read_thumbnail, ctx.objects, blob_id, blob_key(blob_id))
            except ObjectNotFound:
                raise TeamNotFound("blob not found", "team_blob_not_found") from None
        if thumbnail is None:
            raise TeamNotFound("thumbnail not available", "team_thumbnail_unavailable")
        return Response(thumbnail, media_type=image_thumbnails.THUMBNAIL_TYPE,
                        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})

    @router.get("/node/v1/blobs/{blob_id}")
    def node_download_blob(blob_id: str, request: Request, run_id: str | None = None,
                           authorization: str | None = Header(default=None)) -> Any:
        node_id = authenticate_node(ctx, request, authorization)
        with ctx.session() as session:
            row = session.get(tm.TeamBlob, blob_id)
            run = session.get(tm.TeamRun, run_id) if run_id else None
            from awb_cp.team.runs import RunService

            principals = access.for_runtime(session, run) if (
                run and run.node_id == node_id and row and run.space_id == row.space_id
                and not RunService.access_failure(session, run)
            ) else ()
            if row is None or (run_id and not principals) or not access.allows_blob(
                session, row, principals, chat_user_id=access.chat_creator_for_run(session, run),
                upload_user_id=run.originator_user_id if run else row.created_by_id, chat_run=run,
            ):
                raise TeamNotFound("blob not found", "team_blob_not_found")
            meta = (row.filename, row.content_type, row.size_bytes)
        return blob_file_response(ctx, blob_id, *meta)
