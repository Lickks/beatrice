"""Durable personal IM reminders, bound to the originating private chat."""

from __future__ import annotations

import time
from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import func, select

from awb_cp import models as cm
from awb_cp.team.core import TeamError, TeamNotFound, iso

REMINDER = "im_reminder"
MAX_REMINDERS = 20
MIN_REPEAT_SECONDS = 60
MAX_DELAY_SECONDS = 30 * 86400

TOOL_NAMES = frozenset({"solo_im_reminder_create", "solo_im_reminder_list", "solo_im_reminder_cancel"})
TOOLS = (
    {"name": "solo_im_reminder_create", "category": "wakeup",
     "description": "Schedule a reminder or recurring report for this personal IM private chat even when the desktop "
                    "is offline. Use run_prompt=true only when the user asks Beatrice to perform work or read fresh data "
                    "at that time. For a new task's outcome use issue_create.notify_in_im.",
     "input_schema": {"type": "object", "properties": {
         "at": {"type": "string", "description": "ISO 8601 date and time with UTC offset. Resolve the user's timezone first."},
         "text": {"type": "string", "maxLength": 3000},
         "repeat_seconds": {"type": "integer", "minimum": MIN_REPEAT_SECONDS, "maximum": MAX_DELAY_SECONDS},
         "run_prompt": {"type": "boolean", "description": "Run an instruction instead of sending the text verbatim."},
     }, "required": ["at", "text"], "additionalProperties": False}},
    {"name": "solo_im_reminder_list", "category": "wakeup",
     "description": "List pending reminders for this personal IM private conversation.",
     "input_schema": {"type": "object", "properties": {}, "additionalProperties": False}},
    {"name": "solo_im_reminder_cancel", "category": "wakeup",
     "description": "Cancel a pending reminder in this personal IM private conversation.",
     "input_schema": {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"],
                      "additionalProperties": False}},
)


def _view(row: cm.SoloImDelivery) -> dict[str, Any]:
    return {"id": row.id, "at": iso(datetime.fromtimestamp(row.received_at / 1000).astimezone()),
            "text": row.input_json["text"], "repeat_seconds": row.input_json["repeat_seconds"],
            "run_prompt": row.input_json.get("run_prompt", False)}


def call(ctx, session, user_id: str, conversation_id: str, name: str, args: dict[str, Any]) -> Any:
    from awb_cp.solo_im import task_followup_origin

    origin = task_followup_origin(session, ctx, user_id, conversation_id)
    pending = select(cm.SoloImDelivery).where(
        cm.SoloImDelivery.installation_id == origin.installation_id,
        cm.SoloImDelivery.route_json["sender_id"].as_string() == origin.sender_id,
        cm.SoloImDelivery.route_json["chat_id"].as_string() == origin.external_chat_id,
        cm.SoloImDelivery.state == REMINDER,
    )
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
    if set(args) - {"at", "text", "repeat_seconds", "run_prompt"}:
        raise TeamError("unknown reminder arguments", "INVALID_ARGS")
    content = args.get("text")
    raw_at = args.get("at")
    repeat = args.get("repeat_seconds")
    run_prompt = args.get("run_prompt", False)
    if not isinstance(run_prompt, bool):
        raise TeamError("run_prompt must be a boolean", "INVALID_ARGS")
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
        if due.tzinfo is None or not 0 < due.timestamp() - time.time() <= MAX_DELAY_SECONDS:
            raise ValueError()
    except (ValueError, OverflowError, OSError) as exc:
        raise TeamError("请提供未来 30 天内、带时区的提醒时间。", "INVALID_ARGS") from exc
    if repeat is not None and (type(repeat) is not int or not MIN_REPEAT_SECONDS <= repeat <= MAX_DELAY_SECONDS):
        raise TeamError("重复间隔须为 60 至 2592000 秒。", "INVALID_ARGS")
    session.get(cm.SoloImConnection, origin.installation_id, with_for_update=True)
    count = session.scalar(select(func.count()).select_from(cm.SoloImDelivery).where(
        cm.SoloImDelivery.installation_id == origin.installation_id, cm.SoloImDelivery.state == REMINDER,
    ))
    if count >= MAX_REMINDERS:
        raise TeamError("此机器人待发送的提醒已满，请取消旧提醒后再试。", "solo_im_reminder_limit")
    reminder_id = str(uuid4())
    row = cm.SoloImDelivery(id=reminder_id, installation_id=origin.installation_id, external_id=reminder_id,
        received_at=int(due.timestamp() * 1000), state=REMINDER, session_id=conversation_id,
        input_json={"text": content.strip(), "repeat_seconds": repeat, "run_prompt": run_prompt,
                    "media": [], "stop": False},
        route_json={"chat_id": origin.external_chat_id, "thread_id": origin.thread_id, "reply_to": "",
                    "chat_type": origin.chat_type, "sender_id": origin.sender_id, "sender_name": "", "quote": ""})
    session.add(row)
    return _view(row)
