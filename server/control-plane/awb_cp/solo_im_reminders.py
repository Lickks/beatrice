"""Durable personal IM reminders, bound to the originating private chat."""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import func, or_, select, update

from awb_cp import models as cm
from awb_cp.team.chat_wakeups import INPUT, MAX_PER_CHAT, MAX_PER_REQUESTER, normalize_condition, normalize_schedule
from awb_cp.team.core import TeamError, TeamNotFound, iso, now_dt, parse_iso

REMINDER = "im_reminder"

TOOL_NAMES = frozenset({"solo_im_reminder_create", "solo_im_reminder_list", "solo_im_reminder_cancel",
                        "solo_im_reminder_checkin"})
TOOLS = (
    {"name": "solo_im_reminder_create", "category": "wakeup",
     "description": "Schedule a follow-up that reports to the user in this personal IM private chat, even when "
                    "the desktop is offline. Choose a trigger: condition for a task or run event, at for one "
                    "reminder, or interval_seconds for an explicitly requested periodic check. Task status "
                    "conditions are evaluated by the server and do not start the assignee. For its next entry "
                    "into a status, use condition.next_transition=true. For a one-time reminder that should do work "
                    "or read fresh data, set run_prompt=true. For a new task's outcome use issue_create.notify_in_im.",
     "input_schema": {"type": "object", "properties": {
         "at": {"type": "string", "description": "ISO 8601 date and time with UTC offset. Resolve the user's timezone first."},
         "text": {"type": "string", "maxLength": 3000},
         "interval_seconds": {**INPUT["interval_seconds"], "description": "Only for an explicitly requested periodic check."},
         "expires_at": {**INPUT["expires_at"], "description": "Deadline for a condition or periodic check."},
         "expires_in_seconds": {**INPUT["expires_in_seconds"], "description": "Wait this many seconds from now. "
                                "Use this or expires_at to set the deadline for a condition or periodic check."},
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
    if "repeat_seconds" in args:
        raise TeamError(
            "跟进任务状态请传 space、condition 和等待期限。定期检查请传 interval_seconds 和等待期限。",
            "solo_im_repeat_requires_schedule",
        )
    if set(args) - {"text", "run_prompt", "space", "at", "condition", "interval_seconds", "expires_at",
                    "expires_in_seconds"}:
        raise TeamError("unknown reminder arguments", "INVALID_ARGS")
    content = args.get("text")
    if not isinstance(content, str) or not (0 < len(content.strip()) <= 3000):
        raise TeamError("提醒内容必须为 1 至 3000 字。", "INVALID_ARGS")
    run_prompt = args.get("run_prompt", False)
    if type(run_prompt) is not bool:
        raise TeamError("run_prompt must be a boolean", "INVALID_ARGS")
    schedule = {key: args[key] for key in ("condition", "at", "interval_seconds", "expires_at", "expires_in_seconds")
                if key in args}
    if (schedule.get("condition") is not None and schedule.get("at") is not None
            and schedule.get("expires_at") is None and schedule.get("expires_in_seconds") is None):
        schedule["expires_at"] = schedule.pop("at")
    now = now_dt()
    kind, next_at, expires_at, repeat = normalize_schedule(schedule, now)
    run_prompt = run_prompt or kind != "time"
    condition, space_id = None, None
    if kind == "condition":
        from awb_cp.team.solo_tokens import identity

        ident = identity(session, user_id, {"space": args.get("space")})
        space_id = ident.space_id
        condition = normalize_condition(session, ctx, ident, args["condition"], now)
    if run_prompt:
        connection = session.get(cm.SoloImConnection, origin.installation_id)
        if not connection.working_dir.startswith("awb://"):
            raise TeamError("定时运行需要使用 AWB 项目。", "solo_im_reminder_workspace_required")

    session.get(cm.User, user_id, with_for_update=True)
    active = select(func.count()).select_from(cm.SoloImDelivery).join(
        cm.SoloImConnection, cm.SoloImConnection.installation_id == cm.SoloImDelivery.installation_id,
    ).where(cm.SoloImConnection.owner_id == user_id, cm.SoloImDelivery.state == REMINDER)
    if (session.scalar(active) >= MAX_PER_REQUESTER
            or session.scalar(active.where(cm.SoloImDelivery.session_id == conversation_id)) >= MAX_PER_CHAT):
        raise TeamError("待处理的跟进已满，请取消旧跟进后再试。", "solo_im_reminder_limit")
    reminder_id = str(uuid4())
    row = cm.SoloImDelivery(id=reminder_id, installation_id=origin.installation_id, external_id=reminder_id,
        received_at=int(parse_iso(next_at).timestamp() * 1000),
        state=REMINDER, session_id=conversation_id,
        input_json={"text": content.strip(), "repeat_seconds": repeat, "run_prompt": run_prompt,
                    "condition": condition, "space_id": space_id, "deadline": int(parse_iso(expires_at).timestamp() * 1000),
                    "kind": kind,
                    "media": [], "stop": False},
        route_json={"chat_id": origin.external_chat_id, "thread_id": origin.thread_id, "reply_to": "",
                    "chat_type": origin.chat_type, "sender_id": origin.sender_id, "sender_name": "", "quote": ""})
    session.add(row)
    return _view(row)
