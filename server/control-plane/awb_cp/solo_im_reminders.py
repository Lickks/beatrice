"""Durable personal IM reminders, bound to the originating private chat."""

from __future__ import annotations

import time
from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import func, or_, select, update

from awb_cp import models as cm
from awb_cp.team.chat_wakeups import INPUT
from awb_cp.team.core import TeamError, TeamNotFound, iso, now_dt

REMINDER = "im_reminder"
MIN_REPEAT_SECONDS = 60
MAX_DELAY_SECONDS = 30 * 86400

TOOL_NAMES = frozenset({"solo_im_reminder_create", "solo_im_reminder_list", "solo_im_reminder_cancel",
                        "solo_im_reminder_checkin"})
TOOLS = (
    {"name": "solo_im_reminder_create", "category": "wakeup",
     "description": "Schedule a follow-up that reports to the user in this personal IM private chat, even when "
                    "the desktop is offline. For 'tell me here when DEMO-42 enters review', pass its space, "
                    "condition and text. The task's assignee is never started by this rule. "
                    "For a time-only reminder that should perform work or read fresh data, set run_prompt=true. "
                    "For a newly assigned task's outcome use issue_create.notify_in_im.",
     "input_schema": {"type": "object", "properties": {
         "at": {"type": "string", "description": "ISO 8601 date and time with UTC offset. Resolve the user's timezone first."},
         "text": {"type": "string", "maxLength": 3000},
         "interval_seconds": {"type": "integer", "description": "Bounded periodic check, with the same limits as Team."},
         "expires_at": {"type": "string", "description": "Optional deadline for a condition or periodic check."},
         "run_prompt": {"type": "boolean", "description": "Run an instruction instead of sending the text verbatim."},
         "space": {"type": "string", "description": "Team space id, slug, or name for a condition."},
         "condition": {**INPUT["condition"], "description": "Conversation trigger. For task status use issue_id and "
                       "state (e.g. in_review) or exact status. Set next_transition=true for the next entry. "
                       "Use expires_at for the deadline."},
     }, "required": ["text"], "additionalProperties": False}},
    {"name": "solo_im_reminder_list", "category": "wakeup",
     "description": "List pending reminders for this personal IM private conversation.",
     "input_schema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "solo_im_reminder_checkin", "category": "wakeup",
     "description": "During a periodic check, keep this check quiet when there's no change to report. "
                    "Set finished=true only if no more checks are needed.",
     "input_schema": {"type": "object", "properties": {"finished": {"type": "boolean"}},
                      "additionalProperties": False}},
    {"name": "solo_im_reminder_cancel", "category": "wakeup",
     "description": "Cancel a pending reminder in this personal IM private conversation.",
     "input_schema": {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"],
                      "additionalProperties": False}},
)



def wake_matching_conditions(session, keys: set[str], now_ms: int) -> None:
    data = cm.SoloImDelivery.input_json
    columns = {"issue": data["condition"]["issue_id"].as_string(),
               "run": data["condition"]["run_id"].as_string(),
               "pr": data["condition"]["pull_request_id"].as_string(),
               "space": data["space_id"].as_string()}
    filters = [columns[kind] == target for key in keys for kind, _, target in [key.partition(":")]
               if kind in columns and target]
    if filters:
        session.execute(update(cm.SoloImDelivery).where(
            cm.SoloImDelivery.state == REMINDER, cm.SoloImDelivery.received_at > now_ms,
            or_(*filters),
        ).values(received_at=now_ms))

def _view(row: cm.SoloImDelivery) -> dict[str, Any]:
    data = row.input_json
    return {"id": row.id, "kind": data.get("kind") or "time", "reply_target": "current_private_chat", "at": iso(datetime.fromtimestamp(row.received_at / 1000).astimezone()),
            "expires_at": iso(datetime.fromtimestamp((data.get("deadline") or row.received_at) / 1000).astimezone()),
            "text": data["text"], "repeat_seconds": data["repeat_seconds"],
            "run_prompt": data.get("run_prompt", False)}


def call(ctx, session, user_id: str, conversation_id: str, name: str, args: dict[str, Any],
         *, require_running: bool = True) -> Any:
    from awb_cp.solo_im import task_followup_origin

    origin = task_followup_origin(session, ctx, user_id, conversation_id, require_running=require_running)
    pending = select(cm.SoloImDelivery).where(
        cm.SoloImDelivery.installation_id == origin.installation_id,
        cm.SoloImDelivery.route_json["sender_id"].as_string() == origin.sender_id,
        cm.SoloImDelivery.route_json["chat_id"].as_string() == origin.external_chat_id,
        cm.SoloImDelivery.state == REMINDER,
    )
    if name == "solo_im_reminder_checkin":
        from awb_cp.solo_im_runner import RUNTIME, RUNNING

        if set(args) - {"finished"} or type(args.get("finished", False)) is not bool:
            raise TeamError("finished must be a boolean", "INVALID_ARGS")
        current = session.scalar(select(cm.SoloImDelivery).where(
            cm.SoloImDelivery.installation_id == origin.installation_id,
            cm.SoloImDelivery.session_id == conversation_id, cm.SoloImDelivery.state == RUNNING,
            cm.SoloImDelivery.input_json[RUNTIME]["node_id"].as_string().is_not(None),
        ).with_for_update().limit(1))
        data = current.input_json if current is not None else {}
        parent_id = data.get("reminder_id")
        parent = session.get(cm.SoloImDelivery, parent_id, with_for_update=True) if parent_id else None
        if parent is None or parent.state != REMINDER or parent.input_json.get("kind") != "check":
            raise TeamError("只有正在执行的定期检查可以登记静默结果。", "solo_im_checkin_not_available")
        if args.get("finished"):
            parent.state = "done"
            return {"finished": True}
        current.input_json = {**data, "quiet_report": True}
        return {"quiet": True}
    if name == "solo_im_reminder_list":
        if args:
            raise TeamError("no arguments expected", "INVALID_ARGS")
        return {"reminders": [_view(row) for row in session.scalars(pending.order_by(cm.SoloImDelivery.received_at))]}
    if name == "solo_im_reminder_cancel":
        if set(args) != {"id"} or not isinstance(args["id"], str):
            raise TeamError("id required", "INVALID_ARGS")
        row = session.scalar(pending.where(cm.SoloImDelivery.id == args["id"]).with_for_update())
        if row is None:
            raise TeamNotFound("找不到当前私聊中待发送的提醒。", "solo_im_reminder_not_found")
        row.state = "cancelled"
        return {"cancelled": row.id}
    if set(args) - {"at", "text", "repeat_seconds", "run_prompt", "condition", "space", "interval_seconds", "expires_at"}:
        raise TeamError("unknown reminder arguments", "INVALID_ARGS")
    content = args.get("text")
    raw_at = args.get("at")
    repeat = args.get("repeat_seconds")
    run_prompt = args.get("run_prompt", False)
    if not isinstance(run_prompt, bool):
        raise TeamError("run_prompt must be a boolean", "INVALID_ARGS")
    condition = None
    space_id = None
    kind = None
    next_at = None
    expires_at = None
    if "condition" in args or "interval_seconds" in args:
        from awb_cp.team.chat_wakeups import normalize_schedule

        if repeat is not None:
            raise TeamError("请选择一种跟进规则。", "INVALID_ARGS")
        schedule = {key: args[key] for key in ("condition", "interval_seconds", "expires_at") if key in args}
        if "condition" in args and raw_at is not None and "expires_at" not in schedule:
            schedule["expires_at"] = raw_at
        kind, next_at, expires_at, repeat = normalize_schedule(schedule, now_dt())
        raw_at = expires_at
        run_prompt = True
    if "condition" in args:
        from awb_cp.team.chat_wakeups import MAX_WAIT_SECONDS, normalize_condition
        from awb_cp.team.solo_tokens import identity

        if repeat is not None:
            raise TeamError("条件唤醒无需重复间隔。", "INVALID_ARGS")
        ident = identity(session, user_id, {"space": args.get("space")})
        space_id = ident.space_id
        condition = normalize_condition(session, ctx, ident, args["condition"], now_dt())
        run_prompt = True
    if run_prompt:
        connection = session.get(cm.SoloImConnection, origin.installation_id)
        if not connection.working_dir.startswith("awb://"):
            raise TeamError("定时运行需要使用 AWB 项目。", "solo_im_reminder_workspace_required")
    if not isinstance(content, str) or not (0 < len(content.strip()) <= 3000):
        raise TeamError("提醒内容必须为 1 至 3000 字。", "INVALID_ARGS")
    try:
        if not isinstance(raw_at, str) or len(raw_at) > 48:
            raise ValueError()
        due = datetime.fromisoformat(raw_at.replace("Z", "+00:00"))
        limit = MAX_WAIT_SECONDS if condition is not None else MAX_DELAY_SECONDS
        if due.tzinfo is None or not 0 < due.timestamp() - time.time() <= limit:
            raise ValueError()
    except (ValueError, OverflowError, OSError) as exc:
        raise TeamError("请提供有效的未来时间，条件唤醒最长等待 7 天，时间提醒最长等待 30 天。", "INVALID_ARGS") from exc
    if repeat is not None and (type(repeat) is not int or not MIN_REPEAT_SECONDS <= repeat <= MAX_DELAY_SECONDS):
        raise TeamError("重复间隔须为 60 至 2592000 秒。", "INVALID_ARGS")
    from awb_cp.team.chat_wakeups import MAX_PER_CHAT, MAX_PER_REQUESTER

    session.get(cm.User, user_id, with_for_update=True)
    active = select(func.count()).select_from(cm.SoloImDelivery).join(
        cm.SoloImConnection, cm.SoloImConnection.installation_id == cm.SoloImDelivery.installation_id,
    ).where(cm.SoloImConnection.owner_id == user_id, cm.SoloImDelivery.state == REMINDER)
    if (session.scalar(active) >= MAX_PER_REQUESTER
            or session.scalar(active.where(cm.SoloImDelivery.session_id == conversation_id)) >= MAX_PER_CHAT):
        raise TeamError("待处理的跟进已满，请取消旧跟进后再试。", "solo_im_reminder_limit")
    reminder_id = str(uuid4())
    row = cm.SoloImDelivery(id=reminder_id, installation_id=origin.installation_id, external_id=reminder_id,
        received_at=int(datetime.fromisoformat(next_at.replace("Z", "+00:00")).timestamp() * 1000)
                    if next_at else int(due.timestamp() * 1000),
        state=REMINDER, session_id=conversation_id,
        input_json={"text": content.strip(), "repeat_seconds": repeat, "run_prompt": run_prompt,
                    "condition": condition, "space_id": space_id, "deadline": int(due.timestamp() * 1000),
                    "kind": kind,
                    "media": [], "stop": False},
        route_json={"chat_id": origin.external_chat_id, "thread_id": origin.thread_id, "reply_to": "",
                    "chat_type": origin.chat_type, "sender_id": origin.sender_id, "sender_name": "", "quote": ""})
    session.add(row)
    return _view(row)
