"""钉钉渠道适配器（ADR-0043），照 Multica ``integrations/dingtalk``：企业内部应用机器人，Stream 模式。

- 入站：控制面拿 AppKey / AppSecret 换一个 Stream 连接地址，主动连钉钉的 WebSocket，收机器人消息、回 ack；
  不需要钉钉能访问控制面，只要控制面能出网到 ``api.dingtalk.com``。
- 出站：机器人发消息接口（单聊 ``oToMessages/batchSend``、群 ``groupMessages/send``），Markdown 消息；
  群里回复先引用提问原文。

和 Multica 的差别：机器人编码直接用 AppKey（企业内部应用机器人两者相同），不查群里的机器人名字来剥 @；
不发「思考中」表情回执；被引用消息里的图片不下载；回复里的附件不发回钉钉。
"""

from __future__ import annotations

import json
import logging
import mimetypes
import queue
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect as ws_connect

from awb_cp.team import channel_engine as ce

log = logging.getLogger("awb.team.channel.dingtalk")

TYPE = "dingtalk"
API_BASE = "https://api.dingtalk.com"
BOT_TOPIC = "/v1.0/im/bot/messages/get"

#: 一条 Markdown 消息切多长（钉钉单条上限约 20000 字节，中文按 3 字节算）
MAX_MESSAGE_CHARS = 4000
MAX_FILE_BYTES = 20 << 20
HTTP_TIMEOUT_SEC = 15.0
#: 这么久没收到任何帧就当连接死了，重连
READ_IDLE_SEC = 90.0
#: 每个连接排队待处理的消息上限
MAX_QUEUED = 256

IMAGE_PLACEHOLDER = "[图片]"


class Unauthorized(RuntimeError):
    pass


# ---------------------------------------------------------------------------
# HTTP（测试里换掉 http_json / http_get）
# ---------------------------------------------------------------------------


def _http_json(url: str, body: dict[str, Any], headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "Accept": "application/json", **headers})
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SEC) as resp:
            status, raw = resp.status, resp.read(1 << 20)
    except urllib.error.HTTPError as error:
        status, raw = error.code, error.read(1 << 20)
    try:
        data = json.loads(raw) if raw else {}
    except ValueError:
        data = {}
    return status, data if isinstance(data, dict) else {}


def _http_get(url: str) -> tuple[bytes, str]:
    with urllib.request.urlopen(url, timeout=60) as resp:
        data = resp.read(MAX_FILE_BYTES + 1)
        return data, resp.headers.get_content_type()


http_json: Callable[[str, dict[str, Any], dict[str, str]], tuple[int, dict[str, Any]]] = _http_json
http_get: Callable[[str], tuple[bytes, str]] = _http_get


def _check(path: str, status: int, data: dict[str, Any]) -> dict[str, Any]:
    if status == 401:
        raise Unauthorized(f"dingtalk {path}: unauthorized")
    if not 200 <= status < 300:
        raise RuntimeError(f"dingtalk {path}: http {status} code={data.get('code')!r} message={data.get('message')!r}")
    return data


_tokens: dict[str, tuple[str, float]] = {}
_tokens_lock = threading.Lock()


def access_token(app_key: str, app_secret: str) -> str:
    """企业内部应用的 accessToken，按 expireIn 缓存（提前 5 分钟换新）。"""
    with _tokens_lock:
        cached = _tokens.get(app_key)
        if cached and cached[1] > time.time():
            return cached[0]
    path = "/v1.0/oauth2/accessToken"
    data = _check(path, *http_json(API_BASE + path, {"appKey": app_key, "appSecret": app_secret}, {}))
    token = str(data.get("accessToken") or "")
    if not token:
        raise RuntimeError("dingtalk access token response has no accessToken")
    ttl = max(int(data.get("expireIn") or 0), 600)
    with _tokens_lock:
        _tokens[app_key] = (token, time.time() + ttl - 300)
    return token


def api(app_key: str, app_secret: str, path: str, body: dict[str, Any]) -> dict[str, Any]:
    """带 accessToken 调一次开放平台接口；令牌失效时换新重试一次。"""
    for attempt in (0, 1):
        token = access_token(app_key, app_secret)
        try:
            return _check(path, *http_json(API_BASE + path, body, {"x-acs-dingtalk-access-token": token}))
        except Unauthorized:
            with _tokens_lock:
                _tokens.pop(app_key, None)
            if attempt:
                raise
    raise AssertionError("unreachable")


def open_stream(app_key: str, app_secret: str) -> str:
    """换一个 Stream 连接地址（Multica ws_endpoint.go）。"""
    path = "/v1.0/gateway/connections/open"
    data = _check(path, *http_json(API_BASE + path, {
        "clientId": app_key, "clientSecret": app_secret, "ua": "beatrice-dingtalk/1.0",
        "subscriptions": [{"type": "SYSTEM", "topic": "ping"}, {"type": "SYSTEM", "topic": "disconnect"},
                          {"type": "CALLBACK", "topic": BOT_TOPIC}]}, {}))
    endpoint, ticket = str(data.get("endpoint") or ""), str(data.get("ticket") or "")
    parsed = urllib.parse.urlparse(endpoint)
    if parsed.scheme != "wss" or not parsed.netloc or not ticket:
        raise RuntimeError("dingtalk stream: invalid endpoint or ticket")
    query = urllib.parse.parse_qsl(parsed.query) + [("ticket", ticket)]
    return urllib.parse.urlunparse(parsed._replace(query=urllib.parse.urlencode(query)))


def _frame_response(message_id: str, data: str = "", message: str = "") -> str:
    return json.dumps({"code": 200, "headers": {"messageId": message_id, "contentType": "application/json"},
                       "message": message, "data": data})


# ---------------------------------------------------------------------------
# 入站解析（Multica dingtalk/inbound.go 的主干）
# ---------------------------------------------------------------------------


def _replied_text(replied: dict[str, Any]) -> str:
    content = replied.get("content") if isinstance(replied.get("content"), dict) else {}
    kind = str(replied.get("msgType") or "")
    if kind == "text":
        return str(content.get("text") or "")
    if kind == "richText":
        items = content.get("richText") if isinstance(content.get("richText"), list) else []
        return "".join(str(i.get("text") or "") if isinstance(i, dict) and i.get("text") else IMAGE_PLACEHOLDER
                       for i in items if isinstance(i, dict))
    if kind in ("picture", "image"):
        return IMAGE_PLACEHOLDER
    if kind == "file":
        return f"[文件: {content.get('fileName') or '附件'}]"
    if kind == "audio":
        return str(content.get("recognition") or "[语音]")
    return "[引用的内容无法显示]"


def parse_message(data: Any, installation_id: str) -> tuple[ce.InboundMessage, list[tuple[str, str]]] | None:
    """返回 (消息, 要下载的附件 [(downloadCode, 文件名)])；``None`` = 不是成员发的消息（没有 staffId）。"""
    if not isinstance(data, dict) or not data.get("senderStaffId"):
        return None
    group = str(data.get("conversationType") or "") != "1"
    content = data.get("content") if isinstance(data.get("content"), dict) else {}
    kind = str(data.get("msgtype") or "")
    media: list[tuple[str, str]] = []
    text = ""
    if kind == "text":
        text = str((data.get("text") or {}).get("content") or "")
    elif kind == "picture":
        code = content.get("downloadCode") or content.get("pictureDownloadCode")
        if code:
            media.append((str(code), ""))
        else:
            text = "[图片无法读取]"
    elif kind == "richText":
        for item in content.get("richText") or []:
            if not isinstance(item, dict):
                continue
            if item.get("text"):
                text += str(item["text"])
            code = item.get("downloadCode") or item.get("pictureDownloadCode")
            if item.get("type") == "picture" and code:
                media.append((str(code), ""))
    elif kind == "file":
        if content.get("downloadCode"):
            media.append((str(content["downloadCode"]), str(content.get("fileName") or "")))
        else:
            text = f"[文件: {content.get('fileName') or '附件'}]"
    elif kind == "audio":
        text = str(content.get("recognition") or "") or "[语音]"
    elif kind == "video":
        text = "[视频]"
    else:
        text = "[暂不支持的钉钉消息]"

    reply = data.get("text") if isinstance(data.get("text"), dict) else {}
    if not reply.get("repliedMsg") and isinstance(content.get("repliedMsg"), dict):
        reply = content
    replied = reply.get("repliedMsg") if isinstance(reply.get("repliedMsg"), dict) else None
    context = ce.format_quoted(str(replied.get("senderNick") or ""), _replied_text(replied)) if replied else ""
    msg = ce.InboundMessage(
        installation_id=installation_id, message_id=str(data.get("msgId") or ""),
        chat_id=str(data.get("conversationId") or ""), chat_type=ce.GROUP if group else ce.P2P,
        sender_id=str(data["senderStaffId"]), text=text.strip(), sender_name=str(data.get("senderNick") or ""),
        addressed_to_bot=not group or bool(data.get("isInAtList")), context=context)
    return msg, media


def download(app_key: str, app_secret: str, code: str, name: str) -> ce.Media | None:
    try:
        url = str(api(app_key, app_secret, "/v1.0/robot/messageFiles/download",
                      {"robotCode": app_key, "downloadCode": code}).get("downloadUrl") or "")
        if not url:
            raise RuntimeError("empty downloadUrl")
        data, mime = http_get(url)
    except Exception as error:  # noqa: BLE001 - 附件取不到，消息照样处理
        log.warning("dingtalk: file not downloaded: %s", error)
        return None
    if len(data) > MAX_FILE_BYTES:
        log.warning("dingtalk: file over the %d MiB limit", MAX_FILE_BYTES >> 20)
        return None
    if not mime or mime == "application/octet-stream":
        mime = mimetypes.guess_type(name)[0] or mime or "application/octet-stream"
    return ce.Media(filename=name or "dingtalk-file" + (mimetypes.guess_extension(mime) or ""), content_type=mime,
                    data=data)


# ---------------------------------------------------------------------------
# 发消息（Multica dingtalk/outbound_send.go）
# ---------------------------------------------------------------------------


def _quote_block(quote: str) -> str:
    quote = " ".join(quote.split())
    if not quote:
        return ""
    if len(quote) > 80:
        quote = quote[:80] + "…"
    for ch in "\\`*_[]":
        quote = quote.replace(ch, "\\" + ch)
    return f"> {quote}\n\n---\n\n"


def _title(body: str) -> str:
    line = next((ln.strip(" #>*-`") for ln in body.split("\n") if ln.strip(" #>*-`")), "")
    return (line[:20] + "…") if len(line) > 20 else line or "回复"


def send_requests(app_key: str, out: ce.OutboundMessage) -> list[tuple[str, dict[str, Any]]]:
    direct = out.direct_user_id or (out.sender_id if out.chat_type == ce.P2P else "")
    if not direct and not out.chat_id:
        raise RuntimeError("dingtalk: group send has no conversation id")
    calls = []
    for i, chunk in enumerate(ce.split_text(out.text, MAX_MESSAGE_CHARS)):
        text = (_quote_block(out.quote) if i == 0 and not direct else "") + chunk
        body: dict[str, Any] = {"robotCode": app_key, "msgKey": "sampleMarkdown",
                                "msgParam": json.dumps({"title": _title(chunk), "text": text}, ensure_ascii=False)}
        if direct:
            calls.append(("/v1.0/robot/oToMessages/batchSend", {**body, "userIds": [direct]}))
        else:
            calls.append(("/v1.0/robot/groupMessages/send", {**body, "openConversationId": out.chat_id}))
    return calls


class DingTalkChannel:
    def __init__(self, info: ce.InstallationInfo, handler: Callable[[ce.InboundMessage], Any] | None) -> None:
        self.info = info
        self.handler = handler
        self.app_key = str(info.config.get("app_key") or "")
        self.app_secret = str(info.secrets.get("app_secret") or "")

    def send(self, out: ce.OutboundMessage) -> str:
        key = ""
        for path, body in send_requests(self.app_key, out):
            key = str(api(self.app_key, self.app_secret, path, body).get("processQueryKey") or "")
        return key

    def _process(self, data: dict[str, Any]) -> None:
        parsed = parse_message(data, self.info.id)
        if parsed is None or self.handler is None:
            return
        msg, media = parsed
        # 群里没 @ 机器人的消息引擎会丢掉，不用先下附件
        if msg.chat_type == ce.P2P or msg.addressed_to_bot:
            msg.media = [m for m in (download(self.app_key, self.app_secret, c, n) for c, n in media) if m]
        self.handler(msg)

    def _worker(self, jobs: "queue.Queue[dict[str, Any] | None]") -> None:
        # ponytail: 每个连接一条线程按到达顺序处理，不同会话也排队；量大时按会话分队列（Multica dispatcher）
        while (job := jobs.get()) is not None:
            try:
                self._process(job)
            except Exception:  # noqa: BLE001 - 一条消息坏了不影响后面的
                log.exception("dingtalk: message from %s not processed", self.info.id)

    def connect(self, stop: threading.Event, ready: Callable[[], None]) -> None:
        url = open_stream(self.app_key, self.app_secret)
        jobs: queue.Queue[dict[str, Any] | None] = queue.Queue(maxsize=MAX_QUEUED)
        worker = threading.Thread(target=self._worker, args=(jobs,), name=f"dingtalk-{self.info.id}", daemon=True)
        worker.start()
        try:
            with ws_connect(url, open_timeout=10, ping_interval=30, ping_timeout=60, max_size=4 << 20) as ws:
                ready()
                idle_since = time.monotonic()
                while not stop.is_set():
                    try:
                        raw = ws.recv(timeout=1.0)
                    except TimeoutError:
                        if time.monotonic() - idle_since > READ_IDLE_SEC:
                            raise RuntimeError("dingtalk stream: no frame for too long") from None
                        continue
                    except ConnectionClosed as error:
                        raise RuntimeError(f"dingtalk stream closed: {error}") from error
                    idle_since = time.monotonic()
                    if self._frame(ws, raw, jobs):
                        return
        finally:
            jobs.put(None)

    def _frame(self, ws: Any, raw: Any, jobs: "queue.Queue[dict[str, Any] | None]") -> bool:
        """处理一帧；返回 True = 钉钉要求断开（换节点），由 Supervisor 立刻重连。"""
        try:
            frame = json.loads(raw)
        except (TypeError, ValueError):
            return False
        headers = frame.get("headers") if isinstance(frame.get("headers"), dict) else {}
        kind, topic, mid = frame.get("type"), headers.get("topic"), str(headers.get("messageId") or "")
        if kind == "SYSTEM" and topic == "ping":
            ws.send(_frame_response(mid, str(frame.get("data") or ""), "ok"))
        elif kind == "SYSTEM" and topic == "disconnect":
            return True
        elif kind == "CALLBACK" and topic == BOT_TOPIC:
            try:
                data = json.loads(frame.get("data") or "{}")
                jobs.put_nowait(data)
            except ValueError:
                log.warning("dingtalk: unreadable callback frame")
            except queue.Full:
                log.warning("dingtalk: %s queue full, message dropped", self.info.id)
            ws.send(_frame_response(mid))
        return False


ce.FACTORIES[TYPE] = DingTalkChannel
