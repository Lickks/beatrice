"""Route the shared IM adapters to an account's Solo desktop."""
from __future__ import annotations

import base64
import binascii
import logging
import re
import time
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Body, Depends
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.orm import Session

from awb_common.solo_im_prompt import FOLLOWUP_INSTRUCTIONS

from awb_cp import models as cm
from awb_cp.solo_im_runner import QUEUED as RUNTIME_QUEUED, RUNTIME, SoloImRunner
from awb_cp.team import channel_engine as ce, channels, issues, models as tm, project_access
from awb_cp.team.core import (
    ACTOR_MEMBER, TeamContext, TeamConflict, TeamError, TeamForbidden, TeamNotFound,
    iso, iso_after, member_role, new_id, new_token, ok, sha256_hex, user_dependency, wake_job,
)

log = logging.getLogger(__name__)
PREFIX = "/v1/me/im"
DeviceId = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]
Engine = Literal["codex", "claude-code"]
Platform = Literal["dingtalk", "weaver"]
MAX_MEDIA = 20 << 20
MAX_REPLY_FILE = 5 << 20
MAX_REPLY_FILES = 4
MAX_QUEUE = 100
CLAIM_LEASE = 5 * 60
RETENTION = 7 * 86400
DEFAULT_PERMISSION_MODE = "bypassPermissions"
APPROVAL_COMMAND = re.compile(r"/(allow|deny)[ \t]+([A-Za-z0-9_-]{1,64})")
ANSWER_COMMAND = re.compile(r"/answer[ \t]+([A-Za-z0-9_-]{1,64})[ \t]+([\s\S]{1,3000})")
PAIR_COMMAND = re.compile(r"/bind[ \t]+(sim_[A-Za-z0-9_-]{43})")
ISSUE_MENTION = re.compile(r"\[([^\]\n]+)\]\(mention://issue/([A-Za-z0-9_-]{1,64})\)")


def _format_reply(session: Session, text: str, user_id: str, *, private: bool) -> str:
    """Translate accessible issue references to links understood by IM clients."""
    principals = project_access.member(user_id)
    links: dict[str, str | None] = {}

    def replace(match: re.Match[str]) -> str:
        label, issue_id = match.groups()
        if not private:
            return label
        if issue_id not in links:
            issue = session.get(tm.TeamIssue, issue_id)
            links[issue_id] = None
            if (issue is not None and member_role(session, issue.space_id, user_id) is not None
                    and project_access.allows(session, issue.space_id, issue.project_id, principals)):
                links[issue_id] = ce.issue_label(issue.space_id, issue.id, issues.identifier(session, issue))
        return links[issue_id] or label

    return ISSUE_MENTION.sub(replace, text)


def task_followup_origin(session: Session, ctx: TeamContext, user_id: str, session_id: str,
                         *, require_running: bool = True) -> tm.TeamChannelIssueOrigin:
    """Resolve the reply target from the authenticated turn and its stored inbound route."""
    query = select(cm.SoloImDelivery).join(
        cm.SoloImConnection, cm.SoloImConnection.installation_id == cm.SoloImDelivery.installation_id,
    ).join(
        tm.TeamChannelInstallation, tm.TeamChannelInstallation.id == cm.SoloImDelivery.installation_id,
    ).join(
        tm.TeamChannelChatBinding, tm.TeamChannelChatBinding.installation_id == cm.SoloImDelivery.installation_id,
    ).where(
        cm.SoloImConnection.owner_id == user_id,
        cm.SoloImDelivery.session_id == session_id,
        tm.TeamChannelChatBinding.chat_id == session_id,
        tm.TeamChannelChatBinding.chat_type == ce.P2P,
        tm.TeamChannelInstallation.status == "active",
        tm.TeamChannelInstallation.channel_type.in_(ce.active_types(ctx)),
    )
    if require_running:
        query = query.where(cm.SoloImDelivery.state == "running").limit(2)
    else:
        query = (query.where(cm.SoloImDelivery.state.in_(("running", "sent", "failed")))
                 .order_by(cm.SoloImDelivery.received_at.desc()).limit(1))
    rows = session.scalars(query).all()
    if len(rows) != 1:
        raise TeamConflict("请在个人 IM 机器人私聊中请求任务回报。", "solo_im_followup_requires_private_turn")
    route = rows[0].route_json
    if (rows[0].input_json["stop"] or route["chat_type"] != ce.P2P or not route["sender_id"]
            or any(len(route[key]) > 128 for key in ("chat_id", "thread_id", "sender_id"))):
        raise TeamConflict("请在个人 IM 机器人私聊中请求任务回报。", "solo_im_followup_requires_private_turn")
    binding = session.get(tm.TeamChannelUserBinding, (rows[0].installation_id, route["sender_id"]))
    if binding is None or binding.user_id != user_id:
        raise TeamForbidden("个人 IM 机器人账号关联已变更。", "solo_im_followup_binding_changed")
    return tm.TeamChannelIssueOrigin(installation_id=rows[0].installation_id,
        external_chat_id=route["chat_id"], chat_type=ce.P2P, thread_id=route["thread_id"],
        sender_id=route["sender_id"], sender_name=route["sender_name"][:128], created_at=iso())


class Routing(BaseModel):
    model_config = ConfigDict(extra="forbid")

    working_dir: Annotated[str, StringConstraints(pattern=r"^(awb|ssh)://[^\x00-\x1f]+$", max_length=1024)]
    engine: Engine
    model: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)] | None = None


class ProjectPreference(Routing):
    permission_mode: Literal["ask", "acceptEdits", "auto", "bypassPermissions"]
    effort: Literal["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] | None


class Connect(Routing):
    device_id: DeviceId
    channel_type: Platform
    config: dict[str, str]


class Device(BaseModel):
    model_config = ConfigDict(extra="forbid")

    device_id: DeviceId


class Claim(Device):
    claim_id: UUID


class ReplyFile(Claim):
    index: Annotated[int, Field(ge=0, lt=MAX_REPLY_FILES)]
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)]
    mime: Annotated[str, StringConstraints(pattern=r"^[a-zA-Z0-9.+_-]+/[a-zA-Z0-9.+_-]+$", max_length=128)]
    data: Annotated[str, Field(max_length=((MAX_REPLY_FILE + 2) // 3) * 4)]


class Finish(Claim):
    text: Annotated[str, Field(max_length=200_000)]
    success: bool


def _media_key(delivery_id: str, index: int) -> str:
    return f"solo-im/{delivery_id}/{index}"


def _reply_key(delivery_id: str, index: int) -> str:
    return f"solo-im/{delivery_id}/reply/{index}"


def handle_inbound(engine: ce.Router, msg: ce.InboundMessage, typed: str, visible: str) -> ce.Result:
    if not msg.message_id or (msg.chat_type == ce.GROUP and not msg.addressed_to_bot):
        return ce.Result(ce.DROPPED, "invalid_event")
    ctx = engine.ctx
    reply = ""
    result = ce.Result(ce.DROPPED)
    saved: list[str] = []
    delivery_id = str(uuid4())
    message_id = sha256_hex(msg.message_id)
    try:
        with ctx.session() as session:
            inst = session.get(tm.TeamChannelInstallation, msg.installation_id, with_for_update=True)
            connection = session.get(cm.SoloImConnection, msg.installation_id)
            user = session.get(cm.User, connection.owner_id) if connection else None
            if (not inst or not connection or not user or not user.active or inst.status != "active"
                    or inst.channel_type not in ce.active_types(ctx)):
                return ce.Result(ce.DROPPED, "inactive_connection")
            binding = session.get(tm.TeamChannelUserBinding, (inst.id, msg.sender_id))
            command = typed.strip().split(maxsplit=1)
            pairing = bool(command and command[0] == "/bind")
            if pairing and msg.chat_type != ce.P2P:
                return ce.Result(ce.DROPPED, "pairing_requires_private_chat")
            if binding is None:
                if session.scalar(select(tm.TeamChannelUserBinding.external_user_id).where(
                    tm.TeamChannelUserBinding.installation_id == inst.id,
                ).limit(1)) or msg.chat_type != ce.P2P:
                    return ce.Result(ce.DROPPED, "unbound_user")
                if inst.channel_type == "dingtalk":
                    url = engine._binding_url(session, inst, msg)
                    result = ce.Result(ce.NEEDS_BINDING, binding_url=url)
                    reply = ce.reply_text(result, inst.channel_type, typed)
                else:
                    match = PAIR_COMMAND.fullmatch(typed.strip())
                    token = session.get(tm.TeamChannelBindingToken, sha256_hex(match[1])) if match else None
                    if token and token.installation_id == inst.id and not token.external_user_id and not token.used_at and token.expires_at > iso():
                        token.used_at = iso()
                        session.add(tm.TeamChannelUserBinding(
                            installation_id=inst.id, external_user_id=msg.sender_id,
                            space_id="", user_id=connection.owner_id, created_at=iso(),
                        ))
                        result = ce.Result("bound")
                        reply = "绑定成功，发一条消息就可以开始对话。"
                    else:
                        result = ce.Result(ce.NEEDS_BINDING)
                        reply = ("绑定消息无效或已过期。请在 Beatrice 的机器人设置里重新复制绑定消息。"
                                 if pairing else "请在 Beatrice 的机器人设置里复制绑定消息，再发到这个私聊。")
            elif pairing:
                result = ce.Result("bound")
                reply = "这个账号已经绑定，可以直接发消息。"
            else:
                if binding.user_id != connection.owner_id:
                    return ce.Result(ce.DROPPED, "wrong_owner")
                exists = session.scalar(select(cm.SoloImDelivery.id).where(
                    cm.SoloImDelivery.installation_id == inst.id, cm.SoloImDelivery.external_id == message_id,
                ))
                if exists:
                    return ce.Result(ce.DROPPED, "duplicate")
                pending = session.scalar(select(func.count()).select_from(cm.SoloImDelivery).where(
                    cm.SoloImDelivery.installation_id == inst.id, cm.SoloImDelivery.state.in_(("queued", "claimed", RUNTIME_QUEUED, "running")),
                ))
                now = int(time.time())
                if pending >= MAX_QUEUE:
                    reply = "待处理消息已满。请打开接收设备上的 Beatrice，稍后再发。"
                else:
                    chat_id = sha256_hex(msg.chat_id)
                    thread_id = sha256_hex(msg.thread_id) if msg.thread_id else ""
                    route = session.scalar(select(tm.TeamChannelChatBinding).where(
                        tm.TeamChannelChatBinding.installation_id == inst.id,
                        tm.TeamChannelChatBinding.external_chat_id == chat_id,
                        tm.TeamChannelChatBinding.thread_id == thread_id,
                    ))
                    control = ce.parse_control_command(typed)
                    stop = typed.strip() in ("!stop", "/stop")
                    help_command = ce.is_help_command(typed)
                    approval = APPROVAL_COMMAND.fullmatch(typed.strip())
                    answer = ANSWER_COMMAND.fullmatch(typed.strip())
                    active = None
                    if route is not None and msg.chat_type == ce.P2P and (approval or answer or
                            (typed.strip() and not typed.strip().startswith("/") and not msg.has_media and not stop and not control)):
                        active = session.scalar(select(cm.SoloImDelivery).where(
                            cm.SoloImDelivery.installation_id == inst.id,
                            cm.SoloImDelivery.session_id == route.chat_id,
                            cm.SoloImDelivery.state == "running",
                        ).with_for_update().limit(1))
                    runtime = active.input_json.get(RUNTIME, {}) if active is not None else {}
                    questions_pending = [(key, item) for key, item in (runtime.get("pending") or {}).items()
                                         if item.get("questions")]
                    plain_answer = not approval and not answer and len(questions_pending) == 1
                    if (approval or answer or plain_answer) and msg.chat_type == ce.P2P:
                        if plain_answer:
                            approval_code = SoloImRunner.approval_code(active.id, questions_pending[0][0])
                        else:
                            approval_code = approval.group(2) if approval else answer.group(1)
                        request_id = next((key for key in (runtime.get("pending") or {})
                                           if SoloImRunner.approval_code(active.id, key) == approval_code), None)
                        if request_id is None:
                            reply = "没有找到当前私聊中对应的待处理请求。"
                        elif runtime.get("decision"):
                            reply = "已有一条决定正在提交，请稍后再试。"
                        else:
                            pending = runtime["pending"][request_id]
                            questions = pending.get("questions") or []
                            if plain_answer and typed.strip() == "取消":
                                active.input_json = {**active.input_json, RUNTIME: {**runtime, "stop_requested": True}}
                                session.add(cm.SoloImDelivery(
                                    id=delivery_id, installation_id=inst.id, external_id=message_id,
                                    received_at=time.time_ns() // 1_000_000, state="done", session_id=active.session_id,
                                    input_json={"text": typed.strip(), "context": "", "stop": False, "media": []},
                                    route_json=active.route_json,
                                ))
                                reply = "已请求取消这次操作。"
                            elif (answer or plain_answer) and questions:
                                answer_text = typed.strip() if plain_answer else answer.group(2)
                                answers = answer_text.splitlines() if len(questions) > 1 else [answer_text]
                                if len(answer_text) > 3000:
                                    reply = "回答最多 3000 字，请缩短后再回复。"
                                elif len(answers) != len(questions) or any(not item.strip() for item in answers):
                                    reply = f"请按顺序回答 {len(questions)} 个问题，每个答案一行。"
                                else:
                                    answered_at = time.time_ns() // 1_000_000
                                    record = {"id": delivery_id, "text": answer_text, "created_at": answered_at}
                                    active.input_json = {**active.input_json, RUNTIME: {**runtime,
                                        "decision": {"id": request_id, "answers": dict(zip(questions, answers))},
                                        "answers": [*runtime.get("answers", [])[-19:], record],
                                    }}
                                    session.add(cm.SoloImDelivery(
                                        id=delivery_id, installation_id=inst.id, external_id=message_id,
                                        received_at=answered_at, state="done", session_id=active.session_id,
                                        input_json={"text": answer_text, "context": "", "stop": False, "media": []},
                                        route_json=active.route_json,
                                    ))
                                    reply = "已收到回答。"
                            elif approval and not questions:
                                active.input_json = {**active.input_json, RUNTIME: {**runtime, "decision": {
                                    "id": request_id, "allow": approval.group(1) == "allow",
                                }}}
                                reply = "已收到审批决定。"
                            else:
                                reply = "请按提示使用对应的回复命令。"
                    elif help_command:
                        reply = "发消息继续对话。用 /new 或 /clear 开始新的上下文，用 /stop 停止当前回复。"
                    elif stop and route is None:
                        reply = "当前没有正在处理的对话。"
                    else:
                        new_session = route is None or (control is not None and not stop)
                        session_id = str(uuid4()) if new_session else route.chat_id
                        if route is None:
                            session.add(tm.TeamChannelChatBinding(
                                id=new_id("schat"), installation_id=inst.id, space_id="", external_chat_id=chat_id,
                                thread_id=thread_id, chat_type=msg.chat_type, chat_id=session_id, created_at=iso(),
                                updated_at=iso(),
                            ))
                        elif new_session:
                            route.chat_id, route.updated_at = session_id, iso()
                        first = session.scalar(select(cm.SoloImDelivery).where(
                            cm.SoloImDelivery.installation_id == inst.id,
                            cm.SoloImDelivery.session_id == session_id,
                            cm.SoloImDelivery.state != "done",
                        ).order_by(cm.SoloImDelivery.received_at, cm.SoloImDelivery.id).limit(1))
                        server_managed = (
                            msg.chat_type == ce.P2P and connection.working_dir.startswith("awb://")
                            and "solo_im_runtime" in ctx.services
                            and (first is None or first.input_json.get("server_managed", False))
                        )
                        if stop:
                            session.execute(update(cm.SoloImDelivery).where(
                                cm.SoloImDelivery.installation_id == inst.id,
                                cm.SoloImDelivery.session_id == session_id,
                                cm.SoloImDelivery.state.in_(("queued", "claimed", RUNTIME_QUEUED)),
                            ).values(state="cancelled"))
                            if server_managed:
                                active = session.scalars(select(cm.SoloImDelivery).where(
                                    cm.SoloImDelivery.installation_id == inst.id, cm.SoloImDelivery.session_id == session_id,
                                    cm.SoloImDelivery.state == "running",
                                ).with_for_update()).all()
                                for item in active:
                                    if runtime := item.input_json.get(RUNTIME):
                                        item.input_json = {**item.input_json, RUNTIME: {**runtime, "stop_requested": True}}
                                reply = "已请求停止当前回复。" if active else "当前没有正在处理的对话。"
                        text = control[1] if control else msg.text
                        media = []
                        total = 0
                        for item in ([] if stop else msg.load_media()):
                            if total + len(item.data) > MAX_MEDIA:
                                continue
                            index = len(media)
                            key = _media_key(delivery_id, index)
                            ctx.objects.put_bytes(key, item.data, content_type=item.content_type)
                            saved.append(key)
                            total += len(item.data)
                            media.append({"name": item.filename, "mime": item.content_type, "index": index,
                                          "size": len(item.data)})
                        has_turn = bool(text or media or stop or msg.has_selected_context)
                        if server_managed:
                            state = RUNTIME_QUEUED if has_turn and not stop else "done"
                        else:
                            state = "queued" if has_turn else "done"
                        session.add(cm.SoloImDelivery(
                            id=delivery_id, installation_id=inst.id, external_id=message_id,
                            received_at=time.time_ns() // 1_000_000, state=state, session_id=session_id,
                            input_json={"text": text, "context": msg.context, "media": media, "stop": stop,
                                        "server_managed": server_managed},
                            route_json={"chat_id": msg.chat_id, "chat_type": msg.chat_type, "thread_id": msg.thread_id,
                                        "reply_to": msg.message_id, "sender_id": msg.sender_id,
                                        "sender_name": msg.sender_name, "quote": visible[:ce.QUOTE_CHARS]},
                        ))
                        result = ce.Result(ce.INGESTED)
                        if state == "done" and not reply:
                            reply = "已开始新对话。"
                        elif state == "queued" and now - connection.last_seen_at > 30:
                            reply = "消息已收到，接收设备上的 Beatrice 上线后会继续处理。"
    except Exception:
        for key in saved:
            try:
                ctx.objects.delete(key)
            except Exception:
                log.warning("Solo IM could not remove uncommitted media %s", key)
        raise
    if reply:
        engine._reply(msg, result, reply, "" if pairing else visible)
    return result


def _queued(now: int):
    return or_(cm.SoloImDelivery.state == "queued",
               (cm.SoloImDelivery.state == "claimed") & (cm.SoloImDelivery.claim_until < now))


def register(router: APIRouter, ctx: TeamContext, engine: ce.Router) -> None:
    user_dependency_fn = user_dependency(ctx)
    runtime_runner = SoloImRunner(ctx, engine, _format_reply)
    ctx.services["solo_im_runtime"] = runtime_runner
    ctx.jobs.add("solo-im-runtime", 2, runtime_runner.tick, threaded=True)

    def owner(user: dict) -> str:
        if user.get("kind") == "ai":
            raise TeamForbidden("只有个人账号可以连接 Solo IM。", "solo_im_personal_account")
        return user["id"]

    def view(session, inst, connection, device_id):
        bound = session.scalar(select(tm.TeamChannelUserBinding.external_user_id).where(
            tm.TeamChannelUserBinding.installation_id == inst.id,
        ).limit(1))
        latest = session.scalar(select(cm.SoloImDelivery.session_id).where(
            cm.SoloImDelivery.installation_id == inst.id,
            cm.SoloImDelivery.state.in_(("running", "sending", "sent", "failed")),
        ).order_by(cm.SoloImDelivery.received_at.desc(), cm.SoloImDelivery.id.desc()).limit(1))
        return {
            "id": inst.id, "channel_type": inst.channel_type, "bot_name": inst.bot_name,
            "recent_session_id": latest,
            "bound": bool(bound), "working_dir": connection.working_dir, "engine": connection.engine,
            "model": (inst.config_json or {}).get("solo_model"),
            "this_device": connection.device_id == device_id,
            "device_online": int(time.time()) - connection.last_seen_at <= 30,
            "connection": engine.supervisor.state(inst),
        }

    def owned_installation(session, installation_id, owner_id, *, lock=False):
        connection = session.get(cm.SoloImConnection, installation_id)
        inst = session.get(tm.TeamChannelInstallation, installation_id, with_for_update=lock)
        if not connection or connection.owner_id != owner_id or not inst or inst.status != "active":
            raise TeamNotFound("机器人连接不存在。", "solo_im_not_found")
        return inst, connection

    def get_delivery(session, delivery_id, user, device_id, *, lock=False):
        row = session.get(cm.SoloImDelivery, str(delivery_id), with_for_update=lock)
        if row is None:
            raise TeamNotFound("消息不存在。", "solo_im_message_not_found")
        inst, connection = owned_installation(session, row.installation_id, owner(user))
        if connection.device_id != device_id or inst.channel_type not in ce.active_types(ctx):
            raise TeamNotFound("消息不存在。", "solo_im_message_not_found")
        return row, inst, connection

    def connections(session, owner_id, device_id):
        rows = session.execute(select(tm.TeamChannelInstallation, cm.SoloImConnection).join(
            cm.SoloImConnection, cm.SoloImConnection.installation_id == tm.TeamChannelInstallation.id,
        ).where(cm.SoloImConnection.owner_id == owner_id, tm.TeamChannelInstallation.status == "active"))
        return [view(session, inst, connection, device_id) for inst, connection in rows]

    def project_preferences(session, owner_id):
        rows = session.scalars(select(cm.SoloImProjectPreference).where(
            cm.SoloImProjectPreference.owner_id == owner_id,
        ))
        stored = {row.working_dir: row.preference_json for row in rows}
        # Seed the editor from existing installations. Keep their original
        # routing until their owner saves an explicit shared preference.
        legacy = session.execute(select(
            cm.SoloImConnection.working_dir, cm.SoloImConnection.engine, tm.TeamChannelInstallation.config_json,
        ).join(
            tm.TeamChannelInstallation, tm.TeamChannelInstallation.id == cm.SoloImConnection.installation_id,
        ).where(
            cm.SoloImConnection.owner_id == owner_id, tm.TeamChannelInstallation.status == "active",
        ).order_by(tm.TeamChannelInstallation.created_at, tm.TeamChannelInstallation.id))
        for working_dir, engine_id, config in legacy:
            stored.setdefault(working_dir, {
                "working_dir": working_dir, "engine": engine_id, "model": (config or {}).get("solo_model"),
                "permission_mode": DEFAULT_PERMISSION_MODE, "effort": None,
            })
        return list(stored.values())

    @router.get(PREFIX + "/projects")
    def list_projects(user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            return ok(project_preferences(session, owner(user)))

    @router.put(PREFIX + "/projects")
    def save_project(body: ProjectPreference, user: dict = Depends(user_dependency_fn)):
        if body.engine == "codex" and body.permission_mode == "acceptEdits":
            raise TeamError("Codex 不支持此权限模式。", "solo_im_permission_invalid")
        user_id = owner(user)
        with ctx.session() as session:
            session.get(cm.User, user_id, with_for_update=True)
            key = sha256_hex(body.working_dir)
            row = session.get(cm.SoloImProjectPreference, (user_id, key))
            if row is None:
                row = cm.SoloImProjectPreference(owner_id=user_id, project_key=key, working_dir=body.working_dir)
                session.add(row)
            row.preference_json = body.model_dump()
        return ok(body.model_dump())

    @router.get(PREFIX)
    def list_connections(device_id: DeviceId, user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            return ok(connections(session, owner(user), device_id))

    def personal(_session, ident):
        return ident.actor_type == ACTOR_MEMBER and ident.run_id is None

    @ctx.tools.register(
        "solo_im_list", category="user",
        description="List your personal DingTalk and Weaver E10 bot connections and enabled platforms. "
                    "Solo only. Read-only. DingTalk sends a binding link in a private chat. "
                    "For Weaver E10, copy the pairing message from Solo Settings → IM bots.",
        input_schema={"type": "object", "properties": {}, "additionalProperties": False},
        visible=personal,
    )
    def solo_im_list(session, _ctx, ident, args):
        if args or not personal(session, ident):
            raise TeamForbidden("仅个人 Solo 会话可查询自己的机器人。", "solo_im_personal_account")
        rows = connections(session, ident.employee_id, None)
        for row in rows:
            row.pop("this_device")
        return {"channels": rows, "projects": project_preferences(session, ident.employee_id),
                "available_types": sorted(ctx.service.channel_enabled_types())}

    @router.post(PREFIX)
    def connect(body: Connect, user: dict = Depends(user_dependency_fn)):
        user_id = owner(user)
        with ctx.session() as session:
            session.get(cm.User, user_id, with_for_update=True)
            inst = channels.create_installation(session, ctx, user_id, body.channel_type, body.config, "", "")
            connection = cm.SoloImConnection(
                installation_id=inst.id, owner_id=user_id, device_id=body.device_id, engine=body.engine,
                working_dir=body.working_dir, last_seen_at=int(time.time()),
            )
            session.add(connection)
            inst.config_json = {**(inst.config_json or {}), "solo_model": body.model}
            wake_job(session, "channel-supervisor")
            return ok(view(session, inst, connection, body.device_id))

    @router.post(PREFIX + "/{installation_id}/pairing")
    def pairing(installation_id: str, _body: Device, user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            inst, _ = owned_installation(session, installation_id, owner(user), lock=True)
            if inst.channel_type != "weaver":
                raise TeamNotFound("Weaver E10 bot not found", "solo_im_connection_not_found")
            if inst.channel_type not in ce.active_types(ctx):
                raise TeamConflict("管理员尚未启用这个渠道。", "solo_im_platform_disabled")
            if session.scalar(select(tm.TeamChannelUserBinding.external_user_id).where(
                tm.TeamChannelUserBinding.installation_id == inst.id,
            ).limit(1).with_for_update()):
                raise TeamConflict("这个机器人已绑定。", "solo_im_account_bound")
            session.execute(delete(tm.TeamChannelBindingToken).where(
                tm.TeamChannelBindingToken.installation_id == inst.id,
            ))
            token = new_token("sim")
            expires = iso_after(ce.BINDING_TOKEN_TTL_SEC)
            session.add(tm.TeamChannelBindingToken(
                token_hash=sha256_hex(token), installation_id=inst.id, external_user_id="",
                space_id="", created_at=iso(), expires_at=expires,
            ))
        return ok({"message": "/bind " + token, "expires_at": expires})

    @router.patch(PREFIX + "/{installation_id}")
    def configure(installation_id: str, body: Routing, user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            inst, connection = owned_installation(session, installation_id, owner(user), lock=True)
            connection.working_dir, connection.engine = body.working_dir, body.engine
            inst.config_json = {**(inst.config_json or {}), "solo_model": body.model}
        return ok({"updated": True})

    @router.delete(PREFIX + "/{installation_id}")
    def disconnect(installation_id: str, user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            inst, _ = owned_installation(session, installation_id, owner(user), lock=True)
            inst.status, inst.revoked_at, inst.updated_at = "revoked", iso(), iso()
            session.execute(update(cm.SoloImDelivery).where(
                cm.SoloImDelivery.installation_id == inst.id,
                cm.SoloImDelivery.state.in_(("queued", "claimed", RUNTIME_QUEUED, "running")),
            ).values(state="cancelled"))
            wake_job(session, "channel-supervisor")
        return ok({"disconnected": installation_id})

    @router.post(PREFIX + "/poll")
    def poll(body: Device, user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            connections = session.scalars(select(cm.SoloImConnection).join(
                tm.TeamChannelInstallation, cm.SoloImConnection.installation_id == tm.TeamChannelInstallation.id,
            ).where(cm.SoloImConnection.owner_id == owner(user), cm.SoloImConnection.device_id == body.device_id,
                    tm.TeamChannelInstallation.status == "active",
                    tm.TeamChannelInstallation.channel_type.in_(ce.active_types(ctx)))).all()
            ids = [connection.installation_id for connection in connections]
            now = int(time.time())
            for connection in connections:
                connection.last_seen_at = now
            rows = session.scalars(select(cm.SoloImDelivery).where(
                cm.SoloImDelivery.installation_id.in_(ids), _queued(now),
            ).order_by(cm.SoloImDelivery.received_at, cm.SoloImDelivery.id).limit(MAX_QUEUE)).all()
            return ok([{"id": row.id, "session_id": row.session_id, "stop": row.input_json["stop"]} for row in rows])

    def followup_query(user_id: str, session_id: str):
        return select(cm.SoloImDelivery).join(
            cm.SoloImConnection, cm.SoloImConnection.installation_id == cm.SoloImDelivery.installation_id,
        ).where(
            cm.SoloImConnection.owner_id == user_id,
            cm.SoloImDelivery.session_id == session_id,
            cm.SoloImDelivery.input_json["run_prompt"].as_boolean().is_not(None),
        )

    @router.get(PREFIX + "/runtime/{session_id}/followups")
    def followups(session_id: UUID, user: dict = Depends(user_dependency_fn)):
        from awb_cp.solo_im_reminders import REMINDER, _view

        with ctx.session() as session:
            rows = session.scalars(followup_query(owner(user), str(session_id))
                                   .order_by(cm.SoloImDelivery.received_at.desc()).limit(100))
            return ok([{"id": row.id, "title": row.input_json["text"],
                        "status": "active" if row.state == REMINDER else (
                            "cancelled" if row.state == "cancelled" else row.input_json.get("settled_as", "fired")),
                        "kind": row.input_json.get("kind") or "time",
                        "next_eval_at": _view(row)["at"], "expires_at": _view(row)["expires_at"],
                        "last_run_status": {"pending": "queued", "failed": "failed"}.get(
                            row.input_json.get("report_state")),
                        "can_retry": bool(row.input_json.get("last_report")),
                        "report_state": row.input_json.get("report_state"),
                        }
                       for row in rows if "repeat_seconds" in row.input_json])

    @router.post(PREFIX + "/runtime/{session_id}/followups")
    def create_followup(session_id: UUID, args: dict[str, Any] = Body(...),
                        user: dict = Depends(user_dependency_fn)):
        from awb_cp.solo_im_reminders import call

        with ctx.session() as session:
            return ok(call(ctx, session, owner(user), str(session_id), "solo_im_reminder_create", args,
                           require_running=False))

    @router.post(PREFIX + "/runtime/{session_id}/followups/{followup_id}/cancel")
    def cancel_followup(session_id: UUID, followup_id: UUID, user: dict = Depends(user_dependency_fn)):
        from awb_cp.solo_im_reminders import REMINDER

        with ctx.session() as session:
            row = session.scalar(followup_query(owner(user), str(session_id)).where(
                cm.SoloImDelivery.id == str(followup_id), cm.SoloImDelivery.state == REMINDER,
            ).with_for_update())
            if row is None or "repeat_seconds" not in row.input_json:
                raise TeamNotFound("找不到待发送的跟进。", "solo_im_reminder_not_found")
            row.state = "cancelled"
        return ok({"cancelled": True})

    @router.post(PREFIX + "/runtime/{session_id}/followups/{followup_id}/retry")
    def retry_followup(session_id: UUID, followup_id: UUID, user: dict = Depends(user_dependency_fn)):
        user_id = owner(user)
        with ctx.session() as session:
            row = session.scalar(followup_query(user_id, str(session_id)).where(
                cm.SoloImDelivery.id == str(followup_id),
            ).with_for_update())
            if (row is None or row.state == "cancelled" or row.input_json.get("report_state") != "failed"
                    or not row.input_json.get("last_report")):
                raise TeamNotFound("找不到可重试的回报。", "solo_im_reminder_not_found")
            records = runtime_runner._records(session, row.id)
            if records is None or not runtime_runner._condition_allowed(session, row.input_json, user_id):
                raise TeamForbidden("目前无法访问这条跟进。", "solo_im_followup_revoked")
            out = ce.OutboundMessage(**row.route_json, text=row.input_json["last_report"], result="")
            installation = row.installation_id
            row.input_json = {**row.input_json, "report_state": "pending"}
        sent = False
        try:
            engine.supervisor.send(installation, out)
            sent = True
        except Exception:
            raise TeamError("回报未能发回私聊，请稍后重试。", "solo_im_followup_send_failed", status=502) from None
        finally:
            with ctx.session() as session:
                row = session.get(cm.SoloImDelivery, str(followup_id), with_for_update=True)
                if row is not None:
                    row.input_json = {**row.input_json, "report_state": "sent" if sent else "failed"}
        return ok({"sent": sent})

    @router.get(PREFIX + "/runtime")
    def runtime_history(device_id: DeviceId, after_time: int = 0, after_id: str = "",
                        active: bool = False, user: dict = Depends(user_dependency_fn)):
        sync_at = cm.SoloImDelivery.input_json[RUNTIME]["sync_at"].as_integer()
        with ctx.session() as session:
            query = select(cm.SoloImDelivery).join(
                cm.SoloImConnection, cm.SoloImConnection.installation_id == cm.SoloImDelivery.installation_id,
            ).where(
                cm.SoloImConnection.owner_id == owner(user),
                cm.SoloImConnection.device_id == device_id,
                cm.SoloImDelivery.input_json[RUNTIME]["node_id"].as_string().is_not(None),
            )
            if active:
                query = query.where(cm.SoloImDelivery.state == "running").order_by(cm.SoloImDelivery.received_at)
            else:
                query = query.where(cm.SoloImDelivery.state.in_(("sent", "failed")),
                    or_(sync_at > after_time, (sync_at == after_time) & (cm.SoloImDelivery.id > after_id)),
                ).order_by(sync_at, cm.SoloImDelivery.id)
            rows = session.scalars(query.limit(20)).all()
            records = []
            for row in rows:
                rt = row.input_json[RUNTIME]
                records.append({
                    "id": row.id, "session_id": row.session_id, "received_at": row.received_at,
                    "question": row.input_json["text"], "delivery_state": row.state,
                    "server_managed": row.input_json.get("server_managed", False),
                    "text": rt.get("text") or "", "events": rt.get("events") or [],
                    "failure_reason": rt.get("failure_reason"), "answers": rt.get("answers") or [],
                    "sync_at": rt.get("sync_at") or row.received_at + 1,
                    "waiting_for_approval": any(not item.get("questions") for item in (rt.get("pending") or {}).values()),
                    "pending_question": next((item["operation"] for item in (rt.get("pending") or {}).values()
                                              if item.get("questions")), None),
                    **{key: rt[key] for key in ("channel_type", "working_dir", "engine", "model", "effort", "permission_mode")},
                })
            return ok(records)

    @router.post(PREFIX + "/deliveries/{delivery_id}/claim")
    def claim(delivery_id: UUID, body: Claim, user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            row, inst, connection = get_delivery(session, delivery_id, user, body.device_id, lock=True)
            claim_id = str(body.claim_id)
            now = int(time.time())
            if row.state == "queued" or (row.state == "claimed" and (row.claim_until or 0) < now):
                row.state, row.claim_id, row.claim_until = "claimed", claim_id, now + CLAIM_LEASE
            if row.state != "claimed" or row.claim_id != claim_id:
                raise TeamConflict("消息已被接收或取消。", "solo_im_already_claimed")
            preference = session.get(cm.SoloImProjectPreference, (connection.owner_id, sha256_hex(connection.working_dir)))
            routing = preference.preference_json if preference else {
                "working_dir": connection.working_dir, "engine": connection.engine,
                "model": (inst.config_json or {}).get("solo_model"), "permission_mode": DEFAULT_PERMISSION_MODE, "effort": None,
            }
            payload = {"session_id": row.session_id, "channel_type": inst.channel_type, **routing, **row.input_json}
            # Desktop IM turns supply context to the model. With user text, only that text appears in history.
            if row.route_json["chat_type"] == ce.P2P and payload["text"] and not payload["stop"]:
                payload["context"] = "\n\n".join(filter(None, (
                    "[Beatrice personal IM] " + FOLLOWUP_INSTRUCTIONS, payload["context"],
                )))
            return ok(payload)

    @router.post(PREFIX + "/deliveries/{delivery_id}/defer")
    def defer(delivery_id: UUID, body: Claim, user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            row, _, _ = get_delivery(session, delivery_id, user, body.device_id, lock=True)
            if row.state != "claimed" or row.claim_id != str(body.claim_id):
                raise TeamConflict("此消息已启动或由其他设备领取。", "solo_im_already_started")
            row.state, row.claim_id, row.claim_until = "queued", None, None
        return ok({"deferred": True})

    @router.get(PREFIX + "/deliveries/{delivery_id}/media/{index}")
    def media(delivery_id: UUID, index: int, device_id: DeviceId, claim_id: UUID,
              user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            row, _, _ = get_delivery(session, delivery_id, user, device_id)
            items = row.input_json["media"]
            if row.state != "claimed" or row.claim_id != str(claim_id) or not 0 <= index < len(items):
                raise TeamNotFound("附件不存在。", "solo_im_media_not_found")
        return ok({"base64": base64.b64encode(ctx.objects.get_bytes(_media_key(str(delivery_id), index))).decode("ascii")})

    @router.post(PREFIX + "/deliveries/{delivery_id}/start")
    def start(delivery_id: UUID, body: Claim, user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            row, inst, _ = get_delivery(session, delivery_id, user, body.device_id, lock=True)
            if (row.claim_id != str(body.claim_id) or row.state not in ("claimed", "running")
                    or (row.state == "claimed" and (row.claim_until or 0) < int(time.time()))):
                raise TeamConflict("消息已被取消或超时。", "solo_im_delivery_cancelled")
            fresh = row.state == "claimed"
            row.state = "running"
            installation_id = inst.id
            out = ce.OutboundMessage(**row.route_json, text="")
        if fresh and not row.input_json["stop"]:
            def acknowledge():
                try:
                    engine.supervisor.call(installation_id, "on_ingested", out)
                except Exception:
                    log.warning("Solo IM acknowledgement failed for %s", delivery_id)

            engine.spawn(acknowledge)
        return ok({"started": True})

    @router.post(PREFIX + "/deliveries/{delivery_id}/files")
    def upload(delivery_id: UUID, body: ReplyFile, user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            row, inst, _ = get_delivery(session, delivery_id, user, body.device_id, lock=True)
            if (inst.channel_type != "weaver" or row.state != "running" or row.claim_id != str(body.claim_id)):
                raise TeamConflict("这条消息无法发送附件。", "solo_im_file_unavailable")
            try:
                data = base64.b64decode(body.data, validate=True)
            except (ValueError, binascii.Error) as error:
                raise TeamError("附件编码无效。", "solo_im_file_invalid") from error
            if not data or len(data) > MAX_REPLY_FILE:
                raise TeamError("回复附件不得超过 5 MiB。", "solo_im_file_invalid")
            ctx.objects.put_bytes(_reply_key(row.id, body.index), data, content_type=body.mime)
            uploads = dict(row.input_json.get("reply_files") or {})
            uploads[str(body.index)] = {"name": body.name, "mime": body.mime, "size": len(data)}
            row.input_json = {**row.input_json, "reply_files": uploads}
        return ok({"uploaded": True})

    @router.post(PREFIX + "/deliveries/{delivery_id}/finish")
    def finish(delivery_id: UUID, body: Finish, user: dict = Depends(user_dependency_fn)):
        with ctx.session() as session:
            row, inst, _ = get_delivery(session, delivery_id, user, body.device_id, lock=True)
            if row.claim_id != str(body.claim_id) or row.state not in ("claimed", "running", "sent", "sending", "failed"):
                raise TeamConflict("消息已被取消。", "solo_im_delivery_cancelled")
            if row.state == "sending":
                raise TeamError("结果正在回传。", "solo_im_sending", status=503)
            if row.state in ("sent", "failed"):
                return ok({"sent": row.state == "sent"})
            had_started = row.state == "running" and not row.input_json["stop"]
            row.state, row.claim_until = "sending", int(time.time()) + CLAIM_LEASE
            installation_id = inst.id
            files = [ce.FileRef(_reply_key(row.id, int(index)), value["name"], value["mime"], value["size"])
                     for index, value in sorted((row.input_json.get("reply_files") or {}).items())]
            text = _format_reply(session, body.text or "本轮没有文字回复。", owner(user),
                                private=row.route_json["chat_type"] == ce.P2P)
            out = ce.OutboundMessage(**row.route_json, text=text, result="chat")
        sent = False
        try:
            engine.supervisor.send(installation_id, out)
            if files:
                engine.supervisor.call(installation_id, "send_files", out, files, ctx.objects.get_bytes)
            sent = True
        except Exception:
            log.warning("Solo IM reply failed for %s", delivery_id)
        finally:
            if had_started:
                try:
                    engine.supervisor.call(installation_id, "on_settled", out, sent and body.success)
                except Exception:
                    log.warning("Solo IM completion reaction failed for %s", delivery_id)
            with ctx.session() as session:
                session.execute(update(cm.SoloImDelivery).where(
                    cm.SoloImDelivery.id == str(delivery_id), cm.SoloImDelivery.state == "sending",
                ).values(state="sent" if sent else "failed"))
        return ok({"sent": sent})

    def expire() -> None:
        cutoff = (int(time.time()) - RETENTION) * 1000
        with ctx.session() as session:
            session.execute(update(cm.SoloImDelivery).where(
                cm.SoloImDelivery.state == "sending", cm.SoloImDelivery.claim_until < int(time.time()),
            ).values(state="failed"))
            runtime_node = cm.SoloImDelivery.input_json[RUNTIME]["node_id"].as_string()
            runtime_pruned = cm.SoloImDelivery.input_json[RUNTIME]["media_pruned"].as_boolean()
            rows = session.scalars(select(cm.SoloImDelivery).where(
                cm.SoloImDelivery.received_at < cutoff,
                or_(runtime_node.is_(None), runtime_pruned.is_(None)),
            ).limit(100))
            for row in rows:
                for item in row.input_json["media"]:
                    ctx.objects.delete(_media_key(row.id, item["index"]))
                for index in (row.input_json.get("reply_files") or {}):
                    ctx.objects.delete(_reply_key(row.id, int(index)))
                if runtime := row.input_json.get(RUNTIME):
                    row.input_json = {**row.input_json, "context": "", "media": [],
                                      RUNTIME: {**runtime, "media_pruned": True}}
                else:
                    session.delete(row)

    ctx.jobs.add("solo-im-retention", 60, expire, threaded=True)
