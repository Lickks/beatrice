"""泛微 E10 渠道适配器（ADR-0043），照 multica fork ``task/weaver`` 的 ``integrations/weaver``。

控制面够不到 E10，所以什么都不往外连：

- 入站：E10 机器人的「自定义回调」直接 POST 到 ``/team/hooks/weaver/callback``，请求头 ``secret`` 就是连接时填的回调密钥，
  按它的哈希认出是哪个连接（E10 后台不显示机器人 id，第一条回调来时才记下机器人 id 和名字）。
- 出站：E10 里部署的桥接插件（``deploy/weaver-bridge``）长轮询 ``/team/hooks/weaver/bridge/poll`` 取指令，
  在 E10 内部调 IM / 文件服务，再把结果 POST 回 ``/team/hooks/weaver/bridge/results``。插件用管理端「聊天工具渠道」里的
  桥接令牌认证，整个平台一个插件。

和 multica 的差别：只收发文字和入站附件，回复里的附件不发回 E10；群里最近的聊天只带文字，图片留成「[图片]」；
不做 ``multica chat history`` 那样翻群聊记录的工具。
"""

from __future__ import annotations

import base64
import binascii
import hmac
import json
import logging
import mimetypes
import posixpath
import queue
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable

from fastapi import APIRouter, Body, Header
from fastapi.responses import Response
from sqlalchemy import select

from awb_cp.team import channel_engine as ce
from awb_cp.team import models as tm
from awb_cp.team.core import TeamContext, TeamError, TeamNotFound, sha256_hex

log = logging.getLogger("awb.team.channel.weaver")

TYPE = "weaver"

# 机器人订阅事件：单聊消息、群里 @ 机器人、群里回复机器人
EVENTS = {"7", "8", "9"}

IM_SEND_SINGLE = "/send/sendSingleMsg"
IM_SEND_GROUP = "/send/sendGroupMsg"
IM_QUERY_MESSAGES = "/msg/batchQueryMsgDetail"
IM_GROUP_MESSAGES = "/ai/getGroupMsgSummary"

#: 一条 IM 消息最多多少字（E10 没公布上限，长回复按行切开）
MAX_MESSAGE_CHARS = 4000
#: 单个文件上限：插件把文件 base64 塞在 JSON 里
MAX_FILE_BYTES = 20 << 20

POLL_WAIT_SEC = 25.0
#: 这么久没轮询就算插件离线
ONLINE_GRACE_SEC = 60.0
MAX_COMMANDS_PER_POLL = 16
#: 一条指令等插件回结果的上限
CALL_TIMEOUT_SEC = 20.0
DOWNLOAD_TIMEOUT_SEC = 60.0
#: 回调里读引用消息、群聊记录的上限：回调要等它，缺一块上下文好过消息晚到
CONTEXT_READ_TIMEOUT_SEC = 5.0
#: 插件离线时，回复最多等它这么久再发
SEND_WAIT_ONLINE_SEC = 30 * 60.0

#: 群里 @ 机器人时带上前面多少条聊天；从最近多少条里挑（E10 把机器人回复、系统通知也算进去）
RECENT_CONTEXT_SIZE = 10
RECENT_SCAN_SIZE = 50
MAX_RECENT_TEXT_CHARS = 1000

IMAGE_PLACEHOLDER = "[图片]"


def _file_placeholder(name: str) -> str:
    return f"[文件: {name or '附件'}]"


# ---------------------------------------------------------------------------
# 桥接：控制面和 E10 里插件之间的指令队列（multica weaver/bridge.go）
# ---------------------------------------------------------------------------


class BridgeOffline(RuntimeError):
    """指令没到 E10：插件没在轮询、没取走，或 E10 服务暂时不可用。没执行过，之后重发不会重复。"""


class BridgeFailed(RuntimeError):
    """插件报告指令执行失败。"""


@dataclass
class _Pending:
    done: threading.Event = field(default_factory=threading.Event)
    result: dict[str, Any] | None = None
    taken: bool = False


class Bridge:
    # ponytail: 指令在进程内存里，控制面单进程才成立；多副本要把指令转给持有轮询的那个副本

    def __init__(self) -> None:
        self._queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=256)
        self._waiting: dict[str, _Pending] = {}
        self._lock = threading.Lock()
        self._last_poll = 0.0
        self.clock: Callable[[], float] = time.monotonic
        self.poll_wait = POLL_WAIT_SEC

    def online(self) -> bool:
        return self._last_poll > 0 and self.clock() - self._last_poll < ONLINE_GRACE_SEC

    def _seen(self) -> None:
        self._last_poll = self.clock()

    def call(self, cmd: dict[str, Any], *, timeout: float = CALL_TIMEOUT_SEC, wait_online: float = 0.0) -> dict[str, Any]:
        """排一条指令等插件的结果。``wait_online`` > 0 时插件离线就等它回来（发回复用），否则立刻报离线。"""
        deadline = self.clock() + wait_online
        while not self.online():
            left = deadline - self.clock()
            if left <= 0:
                raise BridgeOffline("E10 bridge plugin is offline")
            time.sleep(min(2.0, left))
        cmd = {**cmd, "id": uuid.uuid4().hex}
        pending = _Pending()
        with self._lock:
            self._waiting[cmd["id"]] = pending
        try:
            self._queue.put_nowait(cmd)
        except queue.Full as error:
            with self._lock:
                self._waiting.pop(cmd["id"], None)
            raise BridgeOffline("E10 bridge command queue is full") from error
        if not pending.done.wait(timeout):
            with self._lock:
                self._waiting.pop(cmd["id"], None)
                taken = pending.taken
            if not taken:  # 轮询窗口里插件停了：没取走就没执行
                raise BridgeOffline(f"E10 bridge plugin did not pick up {cmd['op']}")
            raise TimeoutError(f"E10 bridge {cmd['op']} timed out")
        with self._lock:
            self._waiting.pop(cmd["id"], None)
        res = pending.result or {}
        if not res.get("ok"):
            kind = BridgeOffline if res.get("unavailable") else BridgeFailed
            raise kind(f"{cmd['op']} {res.get('error') or ''}".strip())
        return res

    def im(self, url: str, param: dict[str, Any], **kw: Any) -> dict[str, Any]:
        """经插件调一次 E10 IM 服务（OaRest.executeIm），返回响应里的 data，``actionMsg.code`` 非 0 抛错。"""
        raw = self.call({"op": "im", "url": url, "param": param}, **kw).get("data") or ""
        try:
            body = json.loads(raw) if isinstance(raw, str) else raw
        except ValueError as error:
            raise BridgeFailed(f"{url}: unreadable IM response") from error
        body = body if isinstance(body, dict) else {}
        action = body.get("actionMsg")
        if isinstance(action, dict) and action.get("code") not in (0, "0", None):
            raise BridgeFailed(f"{url}: IM error {action.get('code')}: {action.get('message') or ''}")
        data = body.get("data")
        return data if isinstance(data, dict) else body

    def _take(self, cmd_id: str) -> bool:
        with self._lock:
            pending = self._waiting.get(cmd_id)
            if pending is not None:
                pending.taken = True
            return pending is not None

    def poll(self) -> list[dict[str, Any]]:
        """插件的长轮询：有指令就返回（最多 16 条），没有就等满轮询窗口返回空。调用方已经放弃的指令不发出去。"""
        self._seen()
        try:
            commands = [self._queue.get(timeout=self.poll_wait)]
        except queue.Empty:
            commands = []
        while commands and len(commands) < MAX_COMMANDS_PER_POLL:
            try:
                commands.append(self._queue.get_nowait())
            except queue.Empty:
                break
        self._seen()
        return [c for c in commands if self._take(c["id"])]

    def deliver(self, result: dict[str, Any]) -> None:
        self._seen()
        with self._lock:
            pending = self._waiting.get(str(result.get("id") or ""))
        if pending is not None:
            pending.result = result
            pending.done.set()


BRIDGE = Bridge()


# ---------------------------------------------------------------------------
# 回调解析（multica weaver/inbound.go）
# ---------------------------------------------------------------------------


def _s(value: Any) -> str:
    """E10 的 id 有时是字符串有时是数字。"""
    if value is None or isinstance(value, bool):
        return ""
    return str(value).strip()


def _present(value: Any) -> bool:
    return _s(value) not in ("", "0")


def _ids(value: Any) -> list[str]:
    items = value if isinstance(value, list) else [value]
    return [_s(v) for v in items if _s(v)]


def _im_message(raw: Any) -> dict[str, Any]:
    """回调和消息详情里的 ``msg``：原始 IM 消息的 JSON 字符串。"""
    if isinstance(raw, dict):
        return raw
    try:
        out = json.loads(raw) if isinstance(raw, str) and raw else {}
    except ValueError:
        return {}
    return out if isinstance(out, dict) else {}


def _parts(msg: dict[str, Any]) -> list[dict[str, Any]]:
    return [p for p in msg.get("dt") or [] if isinstance(p, dict)]


def message_text(msg: dict[str, Any]) -> str:
    """消息自己的文字段。和回调的 ``content`` 不同，它保留换行（/issue 靠换行分标题和描述）。"""
    return "".join(str((p.get("txt") or {}).get("v") or "") for p in _parts(msg) if isinstance(p.get("txt"), dict))


@dataclass(frozen=True)
class WeaverFile:
    file_id: str
    name: str
    mime: str
    size: int
    image: bool

    @property
    def placeholder(self) -> str:
        return IMAGE_PLACEHOLDER if self.image else _file_placeholder(self.name)


def message_files(msg: dict[str, Any]) -> list[WeaverFile]:
    """消息里的图片和文件，按出现顺序。图片的文件 id 只在 src 里，文件 id 和 src 里都有。"""
    out = []
    for part in _parts(msg):
        for key, image in (("img", True), ("file", False)):
            f = part.get(key)
            if not isinstance(f, dict):
                continue
            file_id = _s(f.get("id")) if _present(f.get("id")) else _s(f.get("src")) if _present(f.get("src")) else ""
            if file_id:
                try:
                    size = int(_s(f.get("s")) or 0)
                except ValueError:
                    size = 0
                out.append(WeaverFile(file_id, str(f.get("nm") or ""), str(f.get("t") or ""), size, image))
            break
    return out


def _lead_with_placeholders(files: list[WeaverFile], text: str) -> str:
    return "\n".join([f.placeholder for f in files] + ([text] if text.strip() else []))


@dataclass
class Callback:
    """一条机器人回调翻出来的东西：交给引擎的消息、要下载的附件、要读的上下文。"""

    msg: ce.InboundMessage
    files: list[WeaverFile]
    asker: dict[str, str]
    group_id: str
    quoted_id: str
    robot_uid: str


def parse_callback(cb: Any, installation_id: str) -> Callback | None:
    """``None`` = 这条回调不进引擎：不处理的事件、机器人自己的消息、没有消息 id 或既没字也没文件。"""
    if not isinstance(cb, dict) or _s(cb.get("eventType")) not in EVENTS:
        return None
    msg = _im_message(cb.get("msg"))
    uid = _s(cb.get("user_uid")) or _s(msg.get("suid"))
    cid = _s(cb.get("user_cid")) or _s(msg.get("scid"))
    robot_uid = _s(cb.get("robotUid"))
    msg_ids = _ids(cb.get("msgIds"))
    if not uid or uid == robot_uid or not msg_ids:
        return None
    typed = message_text(msg)
    if not typed.strip():
        typed = str(cb.get("content") or "")
    robot_name = str(cb.get("robotName") or "").strip()
    if robot_name:
        typed = typed.replace("@" + robot_name, "")
    if robot_uid:  # 群回调还会把 @ 写成 ":@<机器人 uid>;"，不去掉的话打头的 /new、/clear 就认不出来
        typed = typed.replace(f":@{robot_uid};", "")
    typed = typed.strip()
    files = message_files(msg)
    if not typed and not files:
        return None

    group_id = _s(cb.get("groupId"))
    group = _s(cb.get("msgSource")) != "0" and _present(group_id)
    # 单聊、私聊发绑定链接都要 cid + uid 才发得出去，所以平台用户 id 用 "cid:uid"
    sender_id = f"{cid}:{uid}" if cid else uid
    rmsg = msg.get("rmsg") if isinstance(msg.get("rmsg"), dict) else {}
    quoted_id = _s(rmsg.get("id")) if _present(rmsg.get("id")) else _s(cb.get("refMsgId")) if _present(
        cb.get("refMsgId")) else ""
    inbound = ce.InboundMessage(
        installation_id=installation_id, message_id=msg_ids[0], chat_id=group_id if group else sender_id,
        chat_type=ce.GROUP if group else ce.P2P, sender_id=sender_id, text=typed,
        sender_name=str(msg.get("sname") or ""), addressed_to_bot=True)
    return Callback(msg=inbound, files=files, asker={"cid": cid, "uid": uid}, group_id=group_id if group else "",
                    quoted_id=quoted_id, robot_uid=robot_uid)


# ---------------------------------------------------------------------------
# 回调里补上下文：引用的消息、群里最近的聊天（multica weaver/context.go）
# ---------------------------------------------------------------------------


def _read(bridge: Bridge, url: str, param: dict[str, Any]) -> dict[str, Any]:
    return bridge.im(url, param, timeout=CONTEXT_READ_TIMEOUT_SEC)


def quoted_block(bridge: Bridge, cb: Callback) -> str:
    """被引用的那条消息。机器人自己说过的话已经在对话里，只有它发的文件才值得再引用。"""
    flag = 1 if cb.group_id else 0
    data = _read(bridge, IM_QUERY_MESSAGES, {
        "msgIds": [cb.quoted_id], "user": cb.asker,
        "msgSource": {"flag": flag, "group_id": cb.group_id, "user": cb.asker}})
    details = [d for d in data.get("details") or [] if isinstance(d, dict)]
    if not details:
        return ""
    d = details[0]
    m = _im_message(d.get("msg"))
    files = message_files(m)
    if _s(d.get("fromUid")) == cb.robot_uid and not files:
        return ""
    text = message_text(m) or str(d.get("content") or "")
    return ce.format_quoted(str(d.get("senderName") or m.get("sname") or ""), _lead_with_placeholders(files, text))


def recent_block(bridge: Bridge, cb: Callback) -> str:
    """@ 机器人之前群里最近的聊天（照 Lark 的 recent_context），去掉这条本身和它引用的那条。"""
    data = _read(bridge, IM_GROUP_MESSAGES, {
        "group_id": cb.group_id, "user": cb.asker,
        # type 4 = 取最近 num 条（机器人回复也算）；不带 msgRange E10 会拒绝
        "msgRange": {"type": 4, "num": RECENT_SCAN_SIZE, "mNum": RECENT_SCAN_SIZE, "fNum": 5}})
    raw = data.get("datas") or "[]"
    try:
        entries = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return ""
    skip = {cb.msg.message_id, cb.quoted_id}
    picked = [e for e in entries if isinstance(e, dict) and _s(e.get("m")) not in skip and str(e.get("c") or "").strip()]
    picked = picked[-RECENT_CONTEXT_SIZE:]
    if not picked:
        return ""
    lines = []
    for e in picked:
        text = str(e.get("c"))
        if len(text) > MAX_RECENT_TEXT_CHARS:
            text = text[:MAX_RECENT_TEXT_CHARS] + "…"
        lines.append(f"[{e.get('n') or ''}]: {text.replace('[img]', IMAGE_PLACEHOLDER)}")
    return f'<recent_context count="{len(picked)}">\n' + "\n".join(lines) + "\n</recent_context>"


def build_context(bridge: Bridge, cb: Callback) -> str:
    """顺序照 Lark：最近的聊天 → 引用的消息。读失败就少那一块，不挡消息。"""
    blocks = []
    starts_chat = (ce.parse_control_command(cb.msg.text) or ("",))[0] == "new"
    if cb.group_id and not starts_chat:
        try:
            blocks.append(recent_block(bridge, cb))
        except Exception as error:  # noqa: BLE001 - 上下文是锦上添花
            log.info("weaver: recent group messages not read: %s", error)
    if cb.quoted_id:
        try:
            blocks.append(quoted_block(bridge, cb))
        except Exception as error:  # noqa: BLE001
            log.info("weaver: quoted message not read: %s", error)
    return "\n\n".join(b for b in blocks if b)


def download(bridge: Bridge, f: WeaverFile) -> ce.Media | None:
    if f.size > MAX_FILE_BYTES:
        log.warning("weaver: file %s is %d bytes, over the limit", f.file_id, f.size)
        return None
    try:
        res = bridge.call({"op": "download", "file_id": f.file_id}, timeout=DOWNLOAD_TIMEOUT_SEC)
        data = base64.b64decode(str(res.get("data") or ""), validate=True)
    except (BridgeOffline, BridgeFailed, TimeoutError, binascii.Error, ValueError) as error:
        log.warning("weaver: file %s not downloaded: %s", f.file_id, error)
        return None
    if len(data) > MAX_FILE_BYTES:
        return None
    name = posixpath.basename((f.name or str(res.get("name") or "")).replace("\\", "/")).strip()
    mime = f.mime or str(res.get("mime") or "")
    if not mime or mime == "application/octet-stream":
        mime = mimetypes.guess_type(name)[0] or ("image/png" if f.image else "application/octet-stream")
    if not name.strip("."):
        name = ("weaver-image" if f.image else "weaver-file") + (mimetypes.guess_extension(mime) or "")
    return ce.Media(filename=name, content_type=mime, data=data)


# ---------------------------------------------------------------------------
# 发消息（multica weaver/sender.go）
# ---------------------------------------------------------------------------


def _user(sender_id: str) -> dict[str, str]:
    cid, _, uid = sender_id.rpartition(":")
    return {"cid": cid, "uid": uid}


def send_params(robot_token: str, out: ce.OutboundMessage) -> list[tuple[str, dict[str, Any]]]:
    """一条出站消息要调哪几次 IM 接口。群里第一段引用原消息、@ 提问的人。"""
    direct = out.direct_user_id or (out.sender_id if out.chat_type == ce.P2P else "")
    if direct:
        user = _user(direct)
        if not user["cid"] or not user["uid"]:
            raise RuntimeError("weaver: direct message target has no IM identity")
    calls = []
    for i, chunk in enumerate(ce.split_text(out.text, MAX_MESSAGE_CHARS)):
        param: dict[str, Any] = {"robotToken": robot_token, "txt": chunk, "txtAsMK": 1}
        if direct:
            param["reciver"] = user  # E10 接口的拼写
            calls.append((IM_SEND_SINGLE, param))
            continue
        param["groupId"] = out.chat_id
        if i == 0 and out.reply_to:
            param["rMsgId"] = out.reply_to
        asker = _user(out.sender_id)
        if i == 0 and out.sender_name and asker["cid"]:
            param["txt"] = f"@{out.sender_name} {chunk}"
            param["atUsers"] = [asker]
        calls.append((IM_SEND_GROUP, param))
    return calls


class WeaverChannel:
    """连接没有自己的长连接：插件在轮询就算已连接。"""

    def __init__(self, info: ce.InstallationInfo, _handler: Any) -> None:
        self.info = info

    def connect(self, stop: threading.Event, ready: Callable[[], None]) -> None:
        while True:
            if not BRIDGE.online():
                raise RuntimeError("E10 里的桥接插件没有在轮询 Beatrice")
            ready()
            if stop.wait(5.0):
                return

    def send(self, out: ce.OutboundMessage) -> str:
        token = self.info.secrets.get("robot_token") or ""
        for url, param in send_params(token, out):
            BRIDGE.im(url, param, wait_online=SEND_WAIT_ONLINE_SEC)  # ponytail: 插件离线时各自等，不保证先后
        return ""


ce.FACTORIES[TYPE] = WeaverChannel


# ---------------------------------------------------------------------------
# HTTP：机器人回调、桥接插件
# ---------------------------------------------------------------------------


def _learn_robot(ctx: TeamContext, inst_id: str, cb: dict[str, Any]) -> None:
    """记下回调带来的机器人 id 和名字，界面上才认得出是哪个机器人。不动 updated_at（那会让连接重连）。"""
    uid, name = _s(cb.get("robotUid")), str(cb.get("robotName") or "").strip()
    if not uid:
        return
    with ctx.session() as session:
        inst = session.get(tm.TeamChannelInstallation, inst_id)
        if inst is None:
            return
        config = dict(inst.config_json or {})
        if config.get("robot_uid") == uid and inst.bot_name == name:
            return
        config["robot_uid"] = uid
        inst.config_json, inst.bot_name = config, name[:128]


def register(router: APIRouter, ctx: TeamContext, engine: ce.Router) -> None:
    def enabled() -> None:
        if TYPE not in ce.active_types(ctx):
            raise TeamNotFound("weaver channel is not enabled", "team_channel_type_disabled")

    def bridge_auth(authorization: str | None) -> None:
        enabled()
        expected = ctx.service.weaver_bridge_token()
        got = (authorization or "").removeprefix("Bearer ")
        if not expected or not authorization or not hmac.compare_digest(got.encode(), expected.encode()):
            raise TeamError("invalid bridge token", "team_channel_bridge_unauthorized", status=401)

    @router.post("/hooks/weaver/callback")
    def weaver_callback(payload: Any = Body(default=None), secret: str | None = Header(default=None)) -> Any:
        enabled()
        with ctx.session() as session:
            inst_id = session.scalar(select(tm.TeamChannelInstallation.id).where(
                tm.TeamChannelInstallation.channel_type == TYPE, tm.TeamChannelInstallation.status == "active",
                tm.TeamChannelInstallation.app_id == sha256_hex(secret or "")))
        if not secret or inst_id is None:
            raise TeamError("unknown callback secret", "team_channel_callback_unauthorized", status=401)
        if isinstance(payload, dict):
            _learn_robot(ctx, inst_id, payload)
        cb = parse_callback(payload, inst_id)
        if cb is not None:
            cb.msg.context = build_context(BRIDGE, cb)
            cb.msg.media = [m for m in (download(BRIDGE, f) for f in cb.files) if m is not None]
            engine.handle(cb.msg)
        return {"code": 0}

    @router.get("/hooks/weaver/bridge/poll")
    def bridge_poll(authorization: str | None = Header(default=None)) -> Any:
        bridge_auth(authorization)
        return {"commands": BRIDGE.poll()}

    @router.post("/hooks/weaver/bridge/results")
    def bridge_results(result: dict[str, Any] = Body(...), authorization: str | None = Header(default=None)) -> Any:
        bridge_auth(authorization)
        if not result.get("id"):
            raise TeamError("result id is required", "team_invalid")
        BRIDGE.deliver(result)
        return Response(status_code=204)
