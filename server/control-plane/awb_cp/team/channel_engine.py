"""聊天工具渠道引擎（ADR-0043）：和具体平台无关的那一半，照 Multica ``integrations/channel`` + ``channel/engine``。

- 适配器（钉钉、泛微……）只管和平台收发：把平台消息翻成 :class:`InboundMessage` 交给 :meth:`Router.handle`，
  按 :class:`OutboundMessage` 发回平台。它们登记在 :data:`FACTORIES`。
- 引擎管其余的：找连接 → 两段式去重 → 群里只认 @ → 账号绑定与成员校验 → 调用权限 → ``/issue`` →
  找到 / 新建 Team 对话（``/new``、``/clear``）→ 写消息、入队运行 → 跑完把结果发回原会话。
- :class:`Supervisor` 给每个启用中的连接起一条连接线程，断了按指数退避重连，配置改了就重连。

和 Multica 的差别：控制面是单进程，不要 Multica 跨副本的连接租约和 Redis 中继；入站附件由适配器同步取回
（``InboundMessage.media``），不走 Multica 的延迟下载与对账；机器人凭证照 GitLab 令牌的口径直接存库、接口不回原文，
开关在管理端，不用 Multica 的 ``MULTICA_<平台>_SECRET_KEY``。
"""

from __future__ import annotations

import logging
import os
import random
import threading
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

from sqlalchemy import delete, event, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import models as tm
from awb_cp.team.blobs import save_blob
from awb_cp.team.chat import _publish_chat
from awb_cp.team.issues import create_issue, identifier
from awb_cp.team.runs import TERMINAL, will_retry
from awb_cp.team.core import (
    ACTOR_MEMBER,
    TeamConflict,
    TeamContext,
    TeamForbidden,
    can_invoke_employee,
    display_name,
    iso,
    iso_after,
    member_role,
    new_id,
    new_token,
    parse_iso,
    sha256_hex,
)

log = logging.getLogger("awb.team.channel")

P2P, GROUP = "p2p", "group"

#: 绑定链接的有效期（照 Multica 约 15 分钟）
BINDING_TOKEN_TTL_SEC = 15 * 60
#: 占位后这么久还没处理完（进程死了），重投的消息可以接手
CLAIM_STALE_SEC = 5 * 60
#: 连接断开后重连的退避上限
RECONNECT_MAX_SEC = 60.0
#: 回复里引用提问原文最多带多少字
QUOTE_CHARS = 256


# ---------------------------------------------------------------------------
# 开关：钉钉、泛微由管理端「聊天工具渠道」打开（service.channel_enabled_types）；lab 的测试渠道看 AWB_CHANNEL_TEST
# ---------------------------------------------------------------------------


def test_channel_enabled() -> bool:
    return os.environ.get("AWB_CHANNEL_TEST", "") == "1"


def active_types(ctx: TeamContext) -> set[str]:
    """现在收发、能连接、界面上看得到的平台。"""
    return ctx.service.channel_enabled_types() | ({"test"} if test_channel_enabled() else set())


# ---------------------------------------------------------------------------
# 平台：连接要填什么、适配器工厂
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FieldSpec:
    key: str
    secret: bool
    min_len: int = 1


@dataclass(frozen=True)
class ChannelSpec:
    fields: tuple[FieldSpec, ...]
    #: 用哪个字段认机器人（写进 installation.app_id，同类型启用中的不能重复）
    route_field: str
    #: 认机器人的值要不要只存哈希（它本身是密钥时）
    route_hashed: bool = False


SPECS: dict[str, ChannelSpec] = {
    "dingtalk": ChannelSpec(fields=(FieldSpec("app_key", False), FieldSpec("app_secret", True)), route_field="app_key"),
    # 泛微 E10：回调里只有请求头 secret 能认出是哪个机器人（见 multica fork 的桥接协议），所以它要唯一
    "weaver": ChannelSpec(fields=(FieldSpec("robot_token", True), FieldSpec("callback_secret", True, 8)),
                          route_field="callback_secret", route_hashed=True),
    "test": ChannelSpec(fields=(FieldSpec("secret", True, 8),), route_field="secret", route_hashed=True),
}


@dataclass
class Media:
    """适配器已经从平台取回的附件内容。"""

    filename: str
    content_type: str
    data: bytes


@dataclass
class InboundMessage:
    """所有平台翻成的统一入站消息（Multica channel.InboundMessage）。"""

    installation_id: str
    #: 平台消息 id，去重键；空 = 平台没给，不去重
    message_id: str
    chat_id: str
    chat_type: str
    #: 平台用户 id，只在同一个机器人里稳定
    sender_id: str
    text: str
    #: 适配器加工 text（拼引用、群上下文）之前用户原本打的字；指令只认它。空 = 同 text
    command_text: str = ""
    sender_name: str = ""
    thread_id: str = ""
    #: 群消息是不是在叫机器人（@ 或回复机器人）；单聊忽略
    addressed_to_bot: bool = False
    #: 平台自带的「新会话」入口（引擎也会认 /clear）
    force_fresh: bool = False
    media: list[Media] = field(default_factory=list)
    #: 适配器补在用户原话前面的上下文（引用的消息、群里最近的聊天）；只进对话内容，不参与指令解析
    context: str = ""


@dataclass
class OutboundMessage:
    """发回平台的一条消息（Multica channel.OutboundMessage）。

    单聊发给 ``sender_id``；群里发进 ``chat_id``，``reply_to`` / ``sender_*`` / ``quote`` 给平台引用原消息、@ 提问的人。
    ``direct_user_id`` 非空时不管在哪，都私聊发给这个人（绑定链接）。
    """

    chat_id: str
    text: str
    chat_type: str = P2P
    thread_id: str = ""
    reply_to: str = ""
    direct_user_id: str = ""
    #: 这条回复答的是谁（平台用户 id / 显示名）
    sender_id: str = ""
    sender_name: str = ""
    #: 提问原文的开头，平台没法按消息 id 引用时拿它做引用块
    quote: str = ""


class Channel(Protocol):
    def connect(self, stop: threading.Event, ready: Callable[[], None]) -> None:
        """连上平台后调 ``ready()``，然后阻塞跑收消息循环，``stop`` 置位时返回；断了抛错，由 Supervisor 退避重连。"""

    def send(self, out: OutboundMessage) -> str:
        """发一条消息，返回平台消息 id。"""


@dataclass
class InstallationInfo:
    id: str
    channel_type: str
    config: dict[str, Any]
    secrets: dict[str, str]
    updated_at: str


#: (连接信息, 入站入口；只发不收时为 None) -> Channel
Factory = Callable[[InstallationInfo, "Callable[[InboundMessage], Result] | None"], Channel]
FACTORIES: dict[str, Factory] = {}


# ---------------------------------------------------------------------------
# 指令（照 Multica fresh_command.go / issue_command.go）
# ---------------------------------------------------------------------------


def _leading_command(body: str, prefix: str) -> tuple[str, str] | None:
    """首个非空行以 ``prefix`` 开头（后面是空白或行尾）时返回 (首行剩余, 其余行)。"""
    lines = body.split("\n")
    first = next((i for i, line in enumerate(lines) if line.strip()), -1)
    if first < 0:
        return None
    trimmed = lines[first].lstrip(" \t")
    if not trimmed.startswith(prefix):
        return None
    rest = trimmed[len(prefix):]
    if rest and rest[0] not in " \t":
        return None
    return rest, "\n".join(lines[first + 1:]) if first + 1 < len(lines) else ""


def parse_control_command(body: str) -> tuple[str, str] | None:
    """``/new [消息]`` → ("new", 消息)；``/clear [消息]`` → ("clear", 消息)。"""
    for kind in ("new", "clear"):
        hit = _leading_command(body, "/" + kind)
        if hit is not None:
            first, others = hit
            parts = [p for p in (first.strip(),) if p] + ([others] if others else [])
            return kind, "\n".join(parts).rstrip(" \t\n")
    return None


def parse_issue_command(body: str) -> tuple[str, str] | None:
    """``/issue <标题>\\n<描述>`` → (标题, 描述)；标题可能为空（回用法提示）。"""
    hit = _leading_command(body, "/issue")
    if hit is None:
        return None
    first, others = hit
    return first.strip(), others.rstrip(" \t\n")


def format_quoted(sender: str, body: str) -> str:
    """引用的一条消息渲染成 Markdown 引用块（Multica channel.FormatQuotedMessage）。"""
    body = body.replace("\r\n", "\n").strip()
    if not body:
        return ""
    quote = "\n".join("> " + line if line else ">" for line in body.split("\n"))
    sender = " ".join(sender.split())
    if sender:
        for a, b in (("\\", "\\\\"), ("*", "\\*"), ("_", "\\_"), ("[", "\\["), ("]", "\\]"), ("`", "\\`")):
            sender = sender.replace(a, b)
        quote = f"> **{sender}:**\n>\n{quote}"
    return quote


def split_text(text: str, limit: int) -> list[str]:
    """长回复按 ``limit`` 字切成几条，尽量在换行处断（Multica weaver splitMessage）。"""
    out = []
    while len(text) > limit:
        cut = next((i for i in range(limit, limit // 2, -1) if text[i - 1] == "\n"), limit)
        out.append(text[:cut].rstrip("\n"))
        text = text[cut:]
    return out + [text]


# ---------------------------------------------------------------------------
# 结果与回复文案
# ---------------------------------------------------------------------------

DROPPED, NEEDS_BINDING, INGESTED, FRESH_PENDING, CHAT_STARTED = (
    "dropped", "needs_binding", "ingested", "fresh_pending", "chat_started")
ISSUE_USAGE, AGENT_OFFLINE, AGENT_ARCHIVED, INVOKE_DENIED = (
    "issue_usage", "agent_offline", "agent_archived", "invoke_denied")


@dataclass
class Result:
    outcome: str
    drop_reason: str = ""
    chat_id: str = ""
    run_id: str = ""
    issue_identifier: str = ""
    issue_title: str = ""
    issue_duplicate: bool = False
    binding_url: str = ""
    detail: str = ""

    def view(self) -> dict[str, Any]:
        return {k: v for k, v in self.__dict__.items() if v not in ("", False)}


ISSUE_USAGE_TEXT = "请带上任务标题：\n\n/issue <标题>\n[描述]（可选）"
FRESH_PENDING_TEXT = "✅ 已清空上下文，下一条消息会从头开始。"
CHAT_STARTED_TEXT = "✅ 已新开一段对话，下一条消息会进入新对话。"
ARCHIVED_TEXT = "⚠️ 这名数字员工已归档，不能再回复。请联系团队空间管理员。"
NO_PUBLIC_URL_TEXT = "Beatrice 管理员还没填对外访问地址，暂时没法关联账号，请联系管理员。"
NOT_MEMBER_TEXT = "你不是这个团队空间的成员，所以不能使用这名数字员工。请先请管理员把你加进团队空间。"


def reply_text(res: Result, employee_name: str) -> str:
    """引擎对这条消息的处理结论要不要先回一句（运行结果另由 :func:`deliver_run` 发）。"""
    if res.outcome == NEEDS_BINDING and not res.binding_url:
        return NO_PUBLIC_URL_TEXT
    if res.outcome == NEEDS_BINDING:
        return (f"第一次使用「{employee_name}」需要先关联 Beatrice 账号，请在 15 分钟内打开下面的链接登录：\n"
                f"{res.binding_url}")
    if res.outcome == INVOKE_DENIED:
        return f"你没有权限让「{employee_name}」干活，请找它的所有者开通。"
    if res.outcome == AGENT_ARCHIVED:
        return ARCHIVED_TEXT
    if res.outcome == AGENT_OFFLINE:
        return f"⚠️ 「{employee_name}」现在没法接这条消息（{res.detail}），不会自动处理。"
    if res.outcome == FRESH_PENDING:
        return FRESH_PENDING_TEXT
    if res.outcome == CHAT_STARTED:
        return CHAT_STARTED_TEXT
    if res.outcome == ISSUE_USAGE:
        return ISSUE_USAGE_TEXT
    if res.outcome == INGESTED and res.issue_identifier:
        if res.issue_duplicate:
            return f"已经有一条没结束的同名任务 {res.issue_identifier}：{res.issue_title}"
        return f"✅ 已创建任务 {res.issue_identifier}：{res.issue_title}"
    if res.outcome == DROPPED and res.drop_reason == "non_member":
        return NOT_MEMBER_TEXT
    return ""


# ---------------------------------------------------------------------------
# 入站流水线（Multica engine/router.go）
# ---------------------------------------------------------------------------


class Router:
    def __init__(self, ctx: TeamContext, supervisor: "Supervisor") -> None:
        self.ctx = ctx
        self.supervisor = supervisor
        #: 后台活怎么起（测试里换成同步执行）
        self.spawn: Callable[[Callable[[], None]], None] = \
            lambda fn: threading.Thread(target=fn, name="team-channel", daemon=True).start()

    # ---------------- 入口 ----------------

    def handle(self, msg: InboundMessage) -> Result:
        """适配器收到一条消息就调它。产品层面的结局（被丢、要绑定……）都是正常返回；抛错 = 基础设施坏了。"""
        if not msg.command_text:
            msg.command_text = msg.text
        control = parse_control_command(msg.command_text)
        start_chat = control is not None and control[0] == "new"
        bare_fresh = False
        if start_chat:
            if msg.text == msg.command_text:
                msg.text = control[1]
            msg.command_text = control[1]
        elif control is not None:
            already = msg.force_fresh
            msg.force_fresh = True
            bare_fresh = control[1] == ""
            if not already:
                msg.text = control[1]

        with self.ctx.session() as session:
            inst = session.get(tm.TeamChannelInstallation, msg.installation_id)
            if inst is None:
                log.warning("channel message for unknown installation %s dropped", msg.installation_id)
                return Result(DROPPED, "invalid_event")
            space_id, employee_id = inst.space_id, inst.employee_id
            # 管理端关掉了这个平台：消息不处理，连接留着，重新打开后照常
            reason = ("revoked_installation" if inst.status != "active"
                      else "" if inst.channel_type in active_types(self.ctx) else "platform_disabled")
            if reason:
                _audit(session, inst, msg, reason)
        if reason:
            return Result(DROPPED, reason)

        token = self._claim(space_id, msg) if msg.message_id else ""
        if token is None:
            with self.ctx.session() as session:
                _audit(session, session.get(tm.TeamChannelInstallation, msg.installation_id), msg, "duplicate")
            return Result(DROPPED, "duplicate")
        try:
            with self.ctx.session() as session:
                res, after = self._process(session, msg, bare_fresh=bare_fresh, start_chat=start_chat)
                if token:
                    self._mark(session, msg, token)
        except Exception:
            if token:
                self._release(msg, token)
            raise
        if after is not None:
            after()
        with self.ctx.session() as session:
            employee = session.get(tm.TeamEmployee, employee_id)
            text = reply_text(res, employee.name if employee else "")
        if text:
            self._reply(msg, res, text)
        return res

    # ---------------- 去重（两段式，Multica Deduper） ----------------

    def _claim(self, space_id: str, msg: InboundMessage) -> str | None:
        token = new_token("tchc")
        try:
            with self.ctx.session() as session:
                session.add(tm.TeamChannelInboundDedup(installation_id=msg.installation_id, message_id=msg.message_id,
                                                       space_id=space_id, status="claimed", claim_token=token,
                                                       claimed_at=iso()))
            return token
        except IntegrityError:
            pass
        with self.ctx.session() as session:
            row = session.get(tm.TeamChannelInboundDedup, (msg.installation_id, msg.message_id))
            if row is None or row.status == "done":
                return None
            claimed = parse_iso(row.claimed_at)
            stale = parse_iso(iso_after(-CLAIM_STALE_SEC))
            if claimed is None or stale is None or claimed > stale:
                return None
            row.claim_token, row.claimed_at = token, iso()  # 上一次处理的进程没了：接手
        return token

    @staticmethod
    def _mark(session: Session, msg: InboundMessage, token: str) -> None:
        row = session.get(tm.TeamChannelInboundDedup, (msg.installation_id, msg.message_id))
        if row is not None and row.claim_token == token:
            row.status = "done"

    def _release(self, msg: InboundMessage, token: str) -> None:
        with self.ctx.session() as session:
            session.execute(delete(tm.TeamChannelInboundDedup).where(
                tm.TeamChannelInboundDedup.installation_id == msg.installation_id,
                tm.TeamChannelInboundDedup.message_id == msg.message_id,
                tm.TeamChannelInboundDedup.claim_token == token))

    # ---------------- 主流程 ----------------

    def _process(self, session: Session, msg: InboundMessage, *, bare_fresh: bool,
                 start_chat: bool) -> tuple[Result, Callable[[], None] | None]:
        inst = session.get(tm.TeamChannelInstallation, msg.installation_id)
        # 3. 群里没叫机器人的不处理（在身份之前：没绑定的人在群里闲聊不会被发绑定链接刷屏）
        if msg.chat_type == GROUP and not msg.addressed_to_bot:
            _audit(session, inst, msg, "not_addressed")
            return Result(DROPPED, "not_addressed"), None
        # 4. 身份：平台账号 → Beatrice 账号，每条都重新确认还是团队空间成员
        binding = session.get(tm.TeamChannelUserBinding, (inst.id, msg.sender_id))
        if binding is None:
            _audit(session, inst, msg, "unbound_user")
            return Result(NEEDS_BINDING, "unbound_user", binding_url=self._binding_url(session, inst, msg)), None
        user = session.get(cm.User, binding.user_id)
        if user is None or not user.active or member_role(session, inst.space_id, binding.user_id) is None:
            _audit(session, inst, msg, "non_member")
            return Result(DROPPED, "non_member"), None
        user_id = binding.user_id
        employee = session.get(tm.TeamEmployee, inst.employee_id)
        if employee is None or employee.archived_at or employee.deleted_at:
            return Result(AGENT_ARCHIVED), None
        # 4b. 调用权限只看发消息的人，不看群会话的归属人（Multica MUL-3963）
        if not can_invoke_employee(session, employee, actor_type=ACTOR_MEMBER, actor_id=user_id):
            _audit(session, inst, msg, "invoke_denied")
            return Result(INVOKE_DENIED, "invoke_denied"), None

        # 7. /issue：建任务指派给这名员工，不进对话（Multica：命令本身不出现在 Chat 里）
        command = None if start_chat else parse_issue_command(msg.command_text)
        if command is not None:
            return self._issue(session, inst, employee, user_id, msg, command), None

        # 5-6. 找到这个平台会话现在接着的 Team 对话；群会话归连接机器人的人（Multica: creator=installer）
        owner = inst.installer_id if msg.chat_type == GROUP else user_id
        route = session.scalar(select(tm.TeamChannelChatBinding).where(
            tm.TeamChannelChatBinding.installation_id == inst.id,
            tm.TeamChannelChatBinding.external_chat_id == msg.chat_id,
            tm.TeamChannelChatBinding.thread_id == msg.thread_id))
        chat = session.get(tm.TeamChat, route.chat_id) if route is not None else None
        if start_chat or chat is None or chat.status != "active":
            chat = self._new_chat(session, inst, owner)
            if route is None:
                route = tm.TeamChannelChatBinding(
                    id=new_id("tchb"), installation_id=inst.id, space_id=inst.space_id, external_chat_id=msg.chat_id,
                    thread_id=msg.thread_id, chat_type=msg.chat_type, chat_id=chat.id, pending_fresh=False,
                    created_at=iso(), updated_at=iso())
                session.add(route)
            route.chat_id, route.pending_fresh, route.updated_at = chat.id, False, iso()
            if start_chat and not msg.text.strip() and not msg.media:
                return Result(CHAT_STARTED, chat_id=chat.id), None
        if bare_fresh and not msg.media:
            route.pending_fresh, route.updated_at = True, iso()
            return Result(FRESH_PENDING, chat_id=chat.id), None

        # 8. 写消息、入队运行（群里的消息标上是谁说的：同一段对话里有好几个人）
        content = msg.text
        if msg.chat_type == GROUP:
            content = f"{display_name(session, user_id)}：{content}"
        if msg.context.strip():
            content = f"{msg.context.strip()}\n\n{content}"
        attachment_ids = [self._save_media(session, inst, user_id, m) for m in msg.media]
        chats = self.ctx.services["chat"]
        try:
            sent = chats.send(session, chat, user_id, content, attachment_ids or None,
                              force_fresh=msg.force_fresh or route.pending_fresh)
        except TeamConflict as error:
            if error.code == "team_chat_employee_archived":
                return Result(AGENT_ARCHIVED), None
            return Result(AGENT_OFFLINE, detail=error.code), None
        except TeamForbidden:
            return Result(INVOKE_DENIED, "invoke_denied"), None
        route.pending_fresh, route.updated_at = False, iso()
        session.add(tm.TeamChannelRunDelivery(
            run_id=sent["run_id"], installation_id=inst.id, space_id=inst.space_id, external_chat_id=msg.chat_id,
            thread_id=msg.thread_id, reply_to=msg.message_id, chat_type=msg.chat_type, sender_id=msg.sender_id,
            sender_name=msg.sender_name[:128], quote=msg.command_text[:QUOTE_CHARS], status="pending",
            created_at=iso()))
        seed = sent.get("title_seed")
        chat_id = chat.id

        def after() -> None:
            if seed:
                title, emp_id, engine, text = seed
                chats.generate_title_async(chat_id, emp_id, engine, title, text, "zh-CN")

        return Result(INGESTED, chat_id=chat.id, run_id=sent["run_id"]), after

    def _new_chat(self, session: Session, inst: tm.TeamChannelInstallation, owner: str) -> tm.TeamChat:
        now = iso()
        chat = tm.TeamChat(id=new_id("tch"), space_id=inst.space_id, employee_id=inst.employee_id, user_id=owner,
                           title="", status="active", created_at=now, updated_at=now)
        session.add(chat)
        session.flush()
        _publish_chat(session, chat, "chat:session_created")
        return chat

    def _issue(self, session: Session, inst: tm.TeamChannelInstallation, employee: tm.TeamEmployee, user_id: str,
               msg: InboundMessage, command: tuple[str, str]) -> Result:
        title, description = command
        if not title:
            return Result(ISSUE_USAGE)
        attachment_ids = [self._save_media(session, inst, user_id, m) for m in msg.media]
        fields = {"title": title, "description": description, "assignee_type": "employee",
                  "assignee_id": employee.user_id, "origin_type": "channel", "origin_id": inst.id,
                  "attachment_ids": attachment_ids or None}
        try:
            with session.begin_nested():
                issue = create_issue(session, self.ctx, space_id=inst.space_id, actor_type=ACTOR_MEMBER,
                                     actor_id=user_id, fields=fields, allow_duplicate=False)
        except TeamConflict as error:
            if error.code != "active_duplicate_issue":
                return Result(AGENT_OFFLINE, detail=error.code)
            dup = (error.data or {}).get("issue") or {}
            return Result(INGESTED, issue_identifier=dup.get("identifier", ""), issue_title=dup.get("title", ""),
                          issue_duplicate=True)
        return Result(INGESTED, issue_identifier=identifier(session, issue), issue_title=issue.title)

    def _save_media(self, session: Session, inst: tm.TeamChannelInstallation, user_id: str, media: Media) -> str:
        return save_blob(session, self.ctx, space_id=inst.space_id, filename=media.filename,
                         content_type=media.content_type, data=media.data, created_by_type=ACTOR_MEMBER,
                         created_by_id=user_id).id

    def _binding_url(self, session: Session, inst: tm.TeamChannelInstallation, msg: InboundMessage) -> str:
        base = self.ctx.service.public_base_url()  # 管理端「对外访问地址」，每次现取
        if not base:
            log.warning("channel binding link not sent: the public base URL is empty")
            return ""
        token = new_token("tchbind")
        session.add(tm.TeamChannelBindingToken(
            token_hash=sha256_hex(token), installation_id=inst.id, external_user_id=msg.sender_id,
            space_id=inst.space_id, expires_at=iso_after(BINDING_TOKEN_TTL_SEC), created_at=iso()))
        return f"{base}/team/channel-bind?token={token}"

    # ---------------- 回复 ----------------

    def _reply(self, msg: InboundMessage, res: Result, text: str) -> None:
        # 绑定链接只私聊发给本人（群里发出去别人也能点）
        out = OutboundMessage(chat_id=msg.chat_id, text=text, chat_type=msg.chat_type, thread_id=msg.thread_id,
                              reply_to=msg.message_id, sender_id=msg.sender_id, sender_name=msg.sender_name,
                              quote=msg.command_text[:QUOTE_CHARS],
                              direct_user_id=msg.sender_id if res.outcome == NEEDS_BINDING and msg.chat_type == GROUP
                              else "")

        def send() -> None:
            try:
                self.supervisor.send(msg.installation_id, out)
            except Exception as error:  # noqa: BLE001 - 回执发不出去不影响消息本身
                log.warning("channel reply (%s) to %s failed: %s", res.outcome, msg.installation_id, error)

        self.spawn(send)

    # ---------------- 运行结束 → 结果发回平台 ----------------

    def on_run_status_changed(self, session: Session, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
        if not run.chat_id or run.status not in TERMINAL or prev_status in TERMINAL:
            return
        if run.status == "failed" and will_retry(run):
            return  # 等重试那次的结局
        delivery, cursor = None, run
        while cursor is not None and delivery is None:  # 自动重试的那次沿用第一次的投递
            delivery = session.get(tm.TeamChannelRunDelivery, cursor.id)
            cursor = session.get(tm.TeamRun, cursor.retry_of_run_id) if cursor.retry_of_run_id else None
        if delivery is None or delivery.status != "pending":
            return
        if run.status == "completed":
            text = run.result_output or ""
        elif run.status == "failed":
            text = f"⚠️ 这次没能完成：{run.error or run.failure_reason or '未知错误'}"
        else:
            text = ""
        if not text.strip():
            delivery.status = "skipped"
            return
        run_id, inst_id = delivery.run_id, delivery.installation_id
        out = OutboundMessage(chat_id=delivery.external_chat_id, text=text, chat_type=delivery.chat_type,
                              thread_id=delivery.thread_id, reply_to=delivery.reply_to, sender_id=delivery.sender_id,
                              sender_name=delivery.sender_name, quote=delivery.quote)
        event.listen(session, "after_commit", lambda _s: self.spawn(lambda: self._deliver(run_id, inst_id, out)),
                     once=True)

    def _deliver(self, run_id: str, inst_id: str, out: OutboundMessage) -> None:
        status, error = "sent", None
        try:
            self.supervisor.send(inst_id, out)
        except Exception as exc:  # noqa: BLE001 - 结果在 Beatrice 对话里照样看得到，这里只记失败
            status, error = "failed", str(exc)[:2000]
            log.warning("channel delivery of run %s failed: %s", run_id, exc)
        with self.ctx.session() as session:
            row = session.get(tm.TeamChannelRunDelivery, run_id)
            if row is not None:
                row.status, row.error, row.sent_at = status, error, iso()


def _audit(session: Session, inst: tm.TeamChannelInstallation | None, msg: InboundMessage, reason: str) -> None:
    if inst is None:
        return
    session.add(tm.TeamChannelInboundAudit(
        id=new_id("tcha"), installation_id=inst.id, space_id=inst.space_id, message_id=msg.message_id[:128],
        external_user_id=msg.sender_id[:128], reason=reason, created_at=iso()))


# ---------------------------------------------------------------------------
# 连接守护（Multica engine/supervisor.go，去掉跨副本租约）
# ---------------------------------------------------------------------------


@dataclass
class _Link:
    info: InstallationInfo
    channel: Channel
    stop: threading.Event
    thread: threading.Thread | None = None
    state: str = "connecting"
    error: str = ""


class Supervisor:
    """每个启用中、平台已有适配器的连接起一条线程：connect 阻塞期间算已连接，抛错就退避重连。"""

    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx
        self.handler: Callable[[InboundMessage], Result] | None = None
        self._links: dict[str, _Link] = {}
        self._lock = threading.Lock()

    def info(self, inst: tm.TeamChannelInstallation) -> InstallationInfo:
        return InstallationInfo(id=inst.id, channel_type=inst.channel_type, config=dict(inst.config_json or {}),
                                secrets=dict(inst.secrets_json or {}), updated_at=inst.updated_at)

    def reconcile(self) -> None:
        with self.ctx.session() as session:
            rows = list(session.scalars(select(tm.TeamChannelInstallation).where(
                tm.TeamChannelInstallation.status == "active",
                tm.TeamChannelInstallation.channel_type.in_(list(set(FACTORIES) & active_types(self.ctx))))))
            wanted = {row.id: self.info(row) for row in rows}
        with self._lock:
            for inst_id, link in list(self._links.items()):
                fresh = wanted.get(inst_id)
                if fresh is None or fresh.updated_at != link.info.updated_at:
                    link.stop.set()
                    del self._links[inst_id]
            for inst_id, info in wanted.items():
                if inst_id not in self._links:
                    self._start(info)

    def _start(self, info: InstallationInfo) -> None:
        link = _Link(info=info, channel=FACTORIES[info.channel_type](info, self.handler), stop=threading.Event())
        link.thread = threading.Thread(target=self._run, args=(link,), name=f"team-channel-{info.id}", daemon=True)
        self._links[info.id] = link
        link.thread.start()

    @staticmethod
    def _run(link: _Link) -> None:
        delay = 1.0

        def ready() -> None:
            link.state, link.error = "connected", ""

        while not link.stop.is_set():
            if link.state != "error":
                link.state = "connecting"
            try:
                link.channel.connect(link.stop, ready)
                delay = 1.0
            except Exception as error:  # noqa: BLE001 - 断线重连
                link.state, link.error = "error", str(error)[:500]
                log.warning("channel %s disconnected: %s", link.info.id, error)
                link.stop.wait(delay * (0.5 + random.random()))
                delay = min(delay * 2, RECONNECT_MAX_SEC)
        link.state = "stopped"

    def stop_all(self) -> None:
        with self._lock:
            for link in self._links.values():
                link.stop.set()
            self._links.clear()

    def state(self, inst: tm.TeamChannelInstallation) -> dict[str, str]:
        """界面上的连接状态：connected / connecting / error / disconnected。重连中保留上一次的错误。"""
        if inst.status != "active":
            return {"state": "disconnected", "error": ""}
        link = self._links.get(inst.id)
        if link is None:
            return {"state": "connecting", "error": ""}
        return {"state": link.state, "error": link.error}

    def send(self, inst_id: str, out: OutboundMessage) -> str:
        link = self._links.get(inst_id)
        if link is not None:
            return link.channel.send(out)
        with self.ctx.session() as session:
            inst = session.get(tm.TeamChannelInstallation, inst_id)
            if inst is None or inst.status != "active":
                raise RuntimeError("channel installation is disconnected")
            factory = FACTORIES.get(inst.channel_type)
            if factory is None:
                raise RuntimeError(f"channel type {inst.channel_type} has no adapter")
            info = self.info(inst)
        return factory(info, None).send(out)  # 还没连上时只建一个发消息用的实例（Multica Config.Handler=nil）
