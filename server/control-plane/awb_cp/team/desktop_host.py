"""Route an employee's desktop MCP tools to the desktop that initiated this run."""

from __future__ import annotations

import asyncio
import re
from collections import deque
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Iterator

from fastapi import APIRouter, Body, Header, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import (
    TeamContext, TeamError, TeamForbidden, TeamNotFound, authenticate_node, authenticate_user,
    new_token, ok, sha256_hex,
)

_HEADER = "x-beatrice-host-device"
_KEY = re.compile(r"[0-9a-f]{64}")
_BINDING = "desktop_host"
_WAKEUP_GRANTS = "desktop_wakeup_grants"
_request_device: ContextVar[tuple[str, str] | None] = ContextVar("team_host_device", default=None)
_LIST = "tools/list"
_CALL = "tools/call"
_FILE_TOOLS = {"host_upload": "read", "host_download": "write"}
_CALL_TIMEOUT = 575
_DOWNLOAD_QUEUE_LIMIT = 6
_DOWNLOAD_QUEUE_TIMEOUT = 20
_DOWNLOAD_QUEUE_CHECK_INTERVAL = 2


async def bind_request(request: Request):
    """Only the authenticated desktop account can contribute a device to a new run."""
    raw = request.headers.get(_HEADER, "")
    if not _KEY.fullmatch(raw) or not request.url.path.startswith("/team/v1/"):
        yield
        return
    ctx = request.app.state.team
    user = await asyncio.to_thread(authenticate_user, ctx, request.headers.get("authorization"))
    with_device = _request_device.set((user["id"], sha256_hex(raw)))
    try:
        yield
    finally:
        _request_device.reset(with_device)


def device_for(user_id: str | None) -> str | None:
    if device := _request_device.get():
        if device[0] == user_id:
            return device[1]
    return None


def attach_to_context(context: dict, user_id: str | None, *, continuation: tm.TeamRun | None = None) -> str | None:
    context.pop(_BINDING, None)
    device = device_for(user_id) or (bound_device(continuation) if continuation is not None else None)
    if device:
        context[_BINDING] = device
    return device


def bound_device(run: tm.TeamRun) -> str | None:
    return (run.context_json or {}).get(_BINDING)


def same_continuation(run: tm.TeamRun | None, *, space_id: str, user_id: str | None,
                      issue_id: str | None = None, chat_id: str | None = None) -> bool:
    return bool(run is not None and user_id and (issue_id or chat_id)
                and run.space_id == space_id and run.originator_user_id == user_id
                and run.issue_id == issue_id and run.chat_id == chat_id)


def issue_handoff_source(session: Session, *, space_id: str, issue_id: str,
                         originator_user_id: str) -> tm.TeamRun | None:
    """Find the server-recorded device for a trusted handoff on the same issue."""
    issue = session.get(tm.TeamIssue, issue_id)
    if issue is None or issue.space_id != space_id:
        return None
    rows = session.scalars(select(tm.TeamRun).where(
        tm.TeamRun.space_id == space_id,
        tm.TeamRun.issue_id == issue_id,
        tm.TeamRun.originator_user_id == originator_user_id,
        tm.TeamRun.context_json[_BINDING].as_string().is_not(None),
    ).order_by(tm.TeamRun.created_at.desc(), tm.TeamRun.id.desc()))
    return next((row for row in rows if bound_device(row)
                 and (row.context_json or {}).get("desktop_host_project_id",
                      (row.context_json or {}).get("runtime_project_id", issue.project_id)) == issue.project_id), None)


def remember_wakeup_grant(session: Session, source: tm.TeamRun, rule_id: str, digest: str) -> None:
    session.refresh(source, with_for_update=True)
    context = source.context_json or {}
    source.context_json = {**context, _WAKEUP_GRANTS: {**context.get(_WAKEUP_GRANTS, {}), rule_id: digest}}


def has_wakeup_grant(source: tm.TeamRun | None, rule_id: str, digest: str) -> bool:
    return bool(source and (source.context_json or {}).get(_WAKEUP_GRANTS, {}).get(rule_id) == digest)


@contextmanager
def restore_device(user_id: str, device: str | None) -> Iterator[None]:
    """Restore an authenticated binding saved with a Solo token or deferred input."""
    state = _request_device.set((user_id, device) if device and _KEY.fullmatch(device) else None)
    try:
        yield
    finally:
        _request_device.reset(state)


@dataclass
class Call:
    run_id: str
    run_token: str
    node_id: str
    target: tuple[str, str]
    method: str
    tool: str
    params: dict
    result: asyncio.Future
    delivered: bool = False
    prepared: bool = False

    @property
    def is_download(self) -> bool:
        return self.method == _CALL and self.params.get("name") == "host_download"


@dataclass
class Device:
    waiting: asyncio.Event = field(default_factory=asyncio.Event)
    pending: set[str] = field(default_factory=set)
    downloads: deque[asyncio.Event] = field(default_factory=deque)
    poll: bool = False
    seen: float = 0


def register(router: APIRouter, ctx: TeamContext) -> None:
    calls: dict[str, Call] = {}
    devices: dict[tuple[str, str], Device] = {}

    def current_target() -> tuple[str, str]:
        if (target := _request_device.get()) is None:
            raise TeamForbidden("当前桌面没有有效的设备标识。请重新登录 Beatrice。", "host_device_required")
        return target

    def validate(run_token: str, node_id: str, tool: str) -> tuple[tm.TeamRun, tuple[str, str]]:
        from awb_cp.team.core import run_has_employee_full_access
        from awb_cp.team.runs import ACTIVE

        with ctx.session() as session:
            ident = ctx.services["runs"].resolve_token(session, run_token)
            run = session.get(tm.TeamRun, ident.run_id)
            if run.node_id != node_id or run.status not in ACTIVE:
                raise TeamForbidden("本次运行已停止或执行节点已变更。", "host_run_unavailable")
            employee = session.get(tm.TeamEmployee, run.employee_id)
            if failure := ctx.services["runs"].access_failure(session, run):
                raise TeamForbidden("任务权限已变更，本次运行不能使用本机工具。", failure[0])
            if tool == "host" and (employee is None or (not employee.host_enabled and not run_has_employee_full_access(run))):
                raise TeamForbidden("数字员工的「本机命令执行」已关闭。请在员工能力中开启后重试。", "host_employee_disabled")
            device = bound_device(run)
            if not device or not run.originator_user_id:
                raise TeamForbidden("本次运行没有发起设备。请在 Beatrice 桌面发起一次新运行。", "host_device_required")
            session.expunge(run)
            return run, (run.originator_user_id, device)

    def own_call(call_id: str) -> Call:
        call = calls.get(call_id)
        if call is None or call.target != current_target() or not call.delivered or call.result.done():
            raise TeamNotFound("本机工具请求已结束。请从当前运行重新发起调用。", "host_call_unavailable")
        return call

    def online_device(target: tuple[str, str]) -> Device:
        device = devices.get(target)
        if device is None or (not device.poll and asyncio.get_running_loop().time() - device.seen > 30):
            raise TeamError("发起设备当前离线。请在那台电脑上打开 Beatrice 后重试。", "host_device_offline", status=503)
        return device

    @asynccontextmanager
    async def download_turn(request: Request, device: Device, call: Call) -> AsyncIterator[None]:
        if len(device.downloads) >= _DOWNLOAD_QUEUE_LIMIT:
            raise TeamError("本机文件回传排队已满，请稍后重试。", "host_device_busy", status=409)
        ready = asyncio.Event()
        device.downloads.append(ready)
        if len(device.downloads) == 1:
            ready.set()
        try:
            if not ready.is_set():
                try:
                    async with asyncio.timeout(_DOWNLOAD_QUEUE_TIMEOUT):
                        while True:
                            try:
                                await asyncio.wait_for(ready.wait(), _DOWNLOAD_QUEUE_CHECK_INTERVAL)
                            except TimeoutError:
                                pass
                            if await request.is_disconnected():
                                raise TeamError("本机文件回传请求已取消。", "host_call_unavailable", status=409)
                            _, target = await asyncio.to_thread(validate, call.run_token, call.node_id, call.tool)
                            if target != call.target:
                                raise TeamForbidden("本机工具请求已失效。", "host_call_unavailable")
                            online_device(target)
                            if ready.is_set():
                                break
                except TimeoutError:
                    raise TeamError("本机文件回传等待超时，请稍后重试。", "host_device_busy", status=409) from None
            yield
        finally:
            was_first = device.downloads[0] is ready
            device.downloads.remove(ready)
            if was_first and device.downloads:
                device.downloads[0].set()

    @router.post("/v1/desktop-host/poll")
    async def poll() -> Any:
        target = current_target()
        now = asyncio.get_running_loop().time()
        for key, device in list(devices.items()):
            if not device.poll and not device.pending and not device.downloads and now - device.seen > 60:
                del devices[key]
        device = devices.setdefault(target, Device())
        if device.poll:
            raise TeamError("这台电脑已有一个本机工具连接。", "host_device_busy", status=409)
        device.poll = True
        try:
            if not device.pending:
                device.waiting.clear()
                try:
                    await asyncio.wait_for(device.waiting.wait(), 20)
                except TimeoutError:
                    return ok(None)
            while device.pending:
                call_id = device.pending.pop()
                if call := calls.get(call_id):
                    call.delivered = True
                    return ok({"id": call_id, "runId": call.run_id, "method": call.method,
                               "tool": call.tool, "params": call.params})
            return ok(None)
        finally:
            device.poll = False
            device.seen = asyncio.get_running_loop().time()

    @router.post("/v1/desktop-host/{call_id}/prepare")
    async def prepare(call_id: str) -> Any:
        call = own_call(call_id)
        if call.method != _CALL or call.prepared:
            raise TeamForbidden("本机工具请求不能重复准备。", "host_call_unavailable")
        run, target = await asyncio.to_thread(validate, call.run_token, call.node_id, call.tool)
        if target != call.target or calls.get(call_id) is not call or call.prepared:
            raise TeamForbidden("本机工具请求已失效。", "host_call_unavailable")
        call.prepared = True
        name = call.params.get("name")
        if call.tool != "host" or name not in _FILE_TOOLS:
            return ok(None)
        args = call.params.get("arguments", {})
        path = args.get("serverPath")
        if not isinstance(path, str) or not path.strip() or "\x00" in path or len(path) > 4096:
            raise TeamError("需要有效的 Server 文件路径。", "host_path_invalid")
        node = await asyncio.to_thread(ctx.store.get_node, call.node_id)
        if not node:
            raise TeamError("本次运行的执行节点已不可用。", "host_node_unavailable", status=503)
        token, _ = ctx.signer.issue_desktop_host_file_token(
            user_id=run.employee_id, node_id=call.node_id, run_id=run.id, call_id=call_id,
            path=path, mode=_FILE_TOOLS[name], overwrite=args.get("overwrite") is True, ttl_seconds=540,
        )
        return ok({"url": node["public_url"], "token": token})

    @router.post("/v1/desktop-host/{call_id}/result")
    async def result(call_id: str, body: dict = Body()) -> Any:
        call = own_call(call_id)
        if call.tool == "browser":
            _, target = await asyncio.to_thread(validate, call.run_token, call.node_id, call.tool)
            if target != call.target or calls.get(call_id) is not call or call.result.done():
                raise TeamForbidden("浏览器请求已失效。", "host_call_unavailable")
        value = body.get("result")
        if not isinstance(value, dict):
            raise TeamError("本机工具返回的数据格式有误。", "host_result_invalid")
        if call.method == _CALL and not call.prepared and value.get("isError") is not True:
            raise TeamForbidden("本机工具请求尚未完成准备。", "host_call_not_prepared")
        call.result.set_result(value)
        return ok(None)

    async def dispatch(device: Device, call: Call, timeout: float) -> Any:
        call_id = new_token("hcr")
        calls[call_id] = call
        device.pending.add(call_id)
        device.waiting.set()
        try:
            value = await asyncio.wait_for(call.result, timeout)
            if call.method == _LIST and value.get("isError") is True:
                content = value.get("content")
                message = content[0].get("text") if isinstance(content, list) and content and isinstance(content[0], dict) else None
                raise TeamError(message or "本机工具当前无法提供工具列表。", "host_tools_unavailable", status=503)
            return ok(value)
        except TimeoutError:
            raise TeamError("发起设备未在时限内返回本机工具结果。请检查电脑上的确认提示。", "host_timeout", status=504)
        finally:
            device.pending.discard(call_id)
            calls.pop(call_id, None)

    @router.post("/node/v1/desktop-host")
    async def request_host(request: Request, body: dict = Body(),
                           authorization: str | None = Header(default=None)) -> Any:
        node_id = await asyncio.to_thread(authenticate_node, ctx, request, authorization)
        token = body.get("token")
        method = body.get("method")
        tool = body.get("tool")
        params = body.get("params", {})
        if (not isinstance(token, str) or method not in (_LIST, _CALL)
                or tool not in ("host", "browser") or not isinstance(params, dict)):
            raise TeamError("本机工具请求参数有误。", "host_request_invalid")
        if method == _CALL and (not isinstance(params.get("name"), str)
                                or not isinstance(params.get("arguments", {}), dict)):
            raise TeamError("本机工具请求参数有误。", "host_request_invalid")
        if tool == "browser" and method == _CALL and params["name"] not in ("list_tools", "call_tool"):
            raise TeamError("未知的浏览器工具。", "host_request_invalid")
        run, target = await asyncio.to_thread(validate, token, node_id, tool)
        loop = asyncio.get_running_loop()
        device = online_device(target)
        call = Call(run.id, token, node_id, target, method, tool, params, loop.create_future())
        if call.is_download:
            deadline = loop.time() + _CALL_TIMEOUT
            async with download_turn(request, device, call):
                return await dispatch(device, call, deadline - loop.time())
        if any(active.target == target and active.tool == tool and active.method == method and not active.is_download for active in calls.values()):
            raise TeamError("发起设备正在处理另一个本机工具请求。请稍后重试。", "host_device_busy", status=409)
        return await dispatch(device, call, 30 if method == _LIST else _CALL_TIMEOUT)
