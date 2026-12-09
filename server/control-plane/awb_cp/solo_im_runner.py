"""Coordinate personal conversations on the user's execution node."""

from __future__ import annotations

import base64
import dataclasses
import json
import logging
import re
import time
from typing import Any
from urllib.parse import unquote, urlsplit
from uuid import uuid4

from sqlalchemy import select

from awb_cp import models as cm
from awb_cp.solo_im_reminders import REMINDER
from awb_cp.team import channel_engine as ce, models as tm, project_access, solo_tokens
from awb_cp.team.core import TeamContext, sha256_hex

log = logging.getLogger(__name__)
QUEUED = "server_queued"
RUNNING = "running"
RUNTIME = "runtime"
RUN_LIMIT_SECONDS = 2 * 3600
START_LIMIT_SECONDS = 60
_FILE_REF = re.compile(r"\[([^\]\n]+)\]\((xdt-file://[^)\n]+)\)")


class SoloImRunner:
    def __init__(self, ctx: TeamContext, engine: ce.Router, format_reply: Any) -> None:
        self.ctx = ctx
        self.engine = engine
        self.format_reply = format_reply

    def _records(self, session, delivery_id: str):
        row = session.get(cm.SoloImDelivery, delivery_id, with_for_update=True)
        if row is None:
            return None
        connection = session.get(cm.SoloImConnection, row.installation_id)
        inst = session.get(tm.TeamChannelInstallation, row.installation_id)
        user = session.get(cm.User, connection.owner_id) if connection is not None else None
        sender_id = row.route_json["sender_id"]
        binding = session.get(tm.TeamChannelUserBinding, (row.installation_id, sender_id))
        if (inst is None or inst.status != "active" or inst.channel_type not in ce.active_types(self.ctx)
                or user is None or not user.active or binding is None or binding.user_id != user.id
                or row.route_json["chat_type"] != ce.P2P):
            row.state = "cancelled"
            return None
        return row, connection, inst, user

    def _claim(self, delivery_id: str) -> None:
        with self.ctx.session() as session:
            records = self._records(session, delivery_id)
            if records is None:
                return
            row, connection, inst, user = records
            if row.state != QUEUED:
                return
            running = session.scalar(select(cm.SoloImDelivery.id).where(
                cm.SoloImDelivery.installation_id == row.installation_id,
                cm.SoloImDelivery.session_id == row.session_id,
                cm.SoloImDelivery.state == RUNNING,
            ).limit(1))
            if running:
                return
            preference = session.get(cm.SoloImProjectPreference, (user.id, sha256_hex(connection.working_dir)))
            routing = preference.preference_json if preference is not None else {
                "working_dir": connection.working_dir, "engine": connection.engine,
                "model": (inst.config_json or {}).get("solo_model"), "effort": None,
                "permission_mode": "bypassPermissions",
            }
            if not routing["working_dir"].startswith("awb://"):
                row.state = "queued"
                return
            assignment = self.ctx.store.get_user_assignment(user.id)
            if assignment is None:
                return
            runtime = {"node_id": assignment["node_id"], "started_at": int(time.time()), "accepted": False,
                       "channel_type": inst.channel_type, **routing}
            row.input_json = {**row.input_json, RUNTIME: runtime}
            row.state = RUNNING

    @staticmethod
    def is_tool_approval(request: dict[str, Any]) -> bool:
        return request.get("kind") in {
            "permission", "item/commandExecution/requestApproval", "item/fileChange/requestApproval",
            "item/permissions/requestApproval", "plan_review",
        }

    @staticmethod
    def approval_code(delivery_id: str, request_id: str) -> str:
        return sha256_hex(f"{delivery_id}:{request_id}")[:24]

    def _notify_approval(self, delivery_id: str, request_id: str, pending: dict[str, Any]) -> None:
        with self.ctx.session() as session:
            records = self._records(session, delivery_id)
            if records is None:
                return
            row, _, _, _ = records
            if row.state != RUNNING:
                return
            op = pending["operation"]
            code = self.approval_code(delivery_id, request_id)
            if pending.get("questions"):
                text = f"需要你的回答：\n{op}\n\n直接在这里回复即可，多个答案每行一条。如果有多条追问同时等待，请在答案前加 /answer {code}。"
            else:
                text = f"等待批准：{op}\n\n发送 /allow {code} 确认本次操作，或 /deny {code} 拒绝。"
            out = ce.OutboundMessage(**row.route_json, text=text, result="")
            installation = row.installation_id
        self.engine.supervisor.send(installation, out)

    def _advance(self, delivery_id: str) -> None:
        with self.ctx.session() as session:
            records = self._records(session, delivery_id)
            if records is None:
                return
            row, _, _, user = records
            data = row.input_json
            runtime = data.get(RUNTIME)
            if row.state != RUNNING or not runtime:
                return
            user_id, conversation_id = user.id, row.session_id
            assignment = self.ctx.store.get_user_assignment(user_id)
            can_run = assignment is not None and assignment["node_id"] == runtime["node_id"]
            if not runtime["accepted"] and not self._condition_allowed(session, data, user_id):
                row.state = "cancelled"
                return
            token = None
            if can_run and not runtime["accepted"]:
                token = solo_tokens.issue_token(session, user_id, conversation_id)
        if not can_run:
            self.finish(delivery_id, "会话的执行节点已变更。请发 /new 后重试。", success=False)
            return
        elapsed = int(time.time()) - runtime["started_at"]
        args = {"user_id": user_id, "delivery_id": delivery_id}
        try:
            if runtime.get("stop_requested"):
                if runtime["accepted"]:
                    self.ctx.node_call(runtime["node_id"], "solo_im_turn_stop", args, timeout=5)
                self.finish(delivery_id, "已停止当前回复。", success=False)
                return
            if elapsed >= RUN_LIMIT_SECONDS:
                self.ctx.node_call(runtime["node_id"], "solo_im_turn_stop", args, timeout=5)
                self.finish(delivery_id, "这轮处理已超时。请在 Beatrice 查看记录后重试。", success=False)
                return
            if not runtime["accepted"]:
                from awb_cp.solo_im import _media_key

                media = [{"name": item["name"], "base64": base64.b64encode(
                    self.ctx.objects.get_bytes(_media_key(delivery_id, item["index"]))).decode("ascii")}
                         for item in data["media"]]
                self.ctx.node_call(runtime["node_id"], "solo_im_turn_start", {
                    **args, "conversation_id": conversation_id, "team_token": token or "",
                    "workspace": runtime["working_dir"].removeprefix("awb://"),
                    "engine": "claude" if runtime["engine"] == "claude-code" else runtime["engine"],
                    "model": runtime["model"] or "", "effort": runtime["effort"] or "",
                    "permission_mode": runtime["permission_mode"], "media": media,
                    "prompt": "\n\n".join(part for part in (data["context"], data["text"]) if part)[:190_000],
                }, timeout=5)
                self._update_runtime(delivery_id, {"accepted": True})
                return
            status = self.ctx.node_call(runtime["node_id"], "solo_im_turn_status", args, timeout=5)
            if status.get("lost") is True:
                self._update_runtime(delivery_id, {"failure_reason": "solo_im_runtime_lost"})
                self.finish(delivery_id, "执行节点上的本轮运行已结束，未能取回结果。请重新发送请求。",
                            success=False, send_reply=not data.get("reminder_id"))
                return
            pending = {}
            for request_id, request in status["pending"].items():
                kind = request["kind"]
                params = request["request"].get("params") or {}
                if self.is_tool_approval(request):
                    operation = json.dumps({**params, "kind": kind}, ensure_ascii=False)
                    if len(operation) <= 1800:
                        pending[request_id] = {"kind": kind, "operation": operation}
                elif kind in ("ask_user_question", "item/tool/requestUserInput"):
                    source = params.get("input") or params.get("arguments") or params
                    raw_questions = source.get("questions") or []
                    questions = [(q.get("id") or q.get("question"), q.get("question"))
                                 for q in raw_questions[:3] if isinstance(q, dict) and isinstance(q.get("question"), str)]
                    if questions:
                        pending[request_id] = {"kind": kind, "questions": [key for key, _ in questions],
                            "operation": "\n".join(f"{i}. {text[:400]}" for i, (_, text) in enumerate(questions, 1))}
            self._update_runtime(delivery_id, {"events": status["events"], "pending": pending})
            if decision := runtime.get("decision"):
                if decision["id"] in pending:
                    kind = pending[decision["id"]]["kind"]
                    if "answers" in decision:
                        answers = decision["answers"]
                        if kind == "item/tool/requestUserInput":
                            response = {"answers": {key: {"answers": [text]} for key, text in answers.items()}}
                        else:
                            response = {"kind": "ask_user_question", "answers": answers}
                    else:
                        allow = decision["allow"]
                        if kind == "plan_review" or runtime["engine"] == "claude-code":
                            response = {"kind": kind, "behavior": "allow" if allow else "deny"}
                        else:
                            response = {"decision": "accept" if allow else "decline"}
                    self.ctx.node_call(runtime["node_id"], "solo_im_turn_reply", {
                        **args, "request_id": decision["id"], "response": response,
                    }, timeout=5)
                self._update_runtime(delivery_id, {"decision": None})
            notified = set(runtime.get("notified", []))
            for request_id, request in pending.items():
                if request_id not in notified:
                    self._notify_approval(delivery_id, request_id, request)
                    notified.add(request_id)
                    self._update_runtime(delivery_id, {"notified": sorted(notified)})
            if result := status["result"]:
                ok = not result["failure_reason"] and not result["interrupted"]
                if result["failure_reason"]:
                    self._update_runtime(delivery_id, {"failure_reason": result["failure_reason"]})
                text = result["output"] if ok else "这轮处理未完成。请在 Beatrice 查看后再试。"
                self.finish(delivery_id, text, success=ok)
        except Exception:
            if elapsed >= RUN_LIMIT_SECONDS:
                self.finish(delivery_id, "执行节点失联，这轮处理已超时。请检查任务状态后再试。", success=False)
            elif not runtime["accepted"] and elapsed >= START_LIMIT_SECONDS:
                self.finish(delivery_id, "执行节点暂时不可用。请稍后重试。", success=False)
            else:
                log.warning("personal IM runtime unavailable for %s", delivery_id)

    def _update_runtime(self, delivery_id: str, patch: dict[str, Any]) -> None:
        with self.ctx.session() as session:
            row = session.get(cm.SoloImDelivery, delivery_id, with_for_update=True)
            if row is not None and row.state == RUNNING:
                data = row.input_json
                row.input_json = {**data, RUNTIME: {**data[RUNTIME], **patch}}

    def _reply_files(self, node_id: str, user_id: str, delivery_id: str, text: str,
                     channel_type: str) -> tuple[str, list[ce.FileRef], dict[str, bytes]]:
        files: list[ce.FileRef] = []
        contents: dict[str, bytes] = {}
        attempted: dict[str, bool] = {}

        def replace(match: re.Match[str]) -> str:
            label, url = match.groups()
            if not ce.delivers_files(channel_type):
                return label
            if url not in attempted:
                attempted[url] = False
                try:
                    parsed = urlsplit(url)
                    if len(files) >= 4 or parsed.netloc or parsed.query or parsed.fragment:
                        return label
                    payload = self.ctx.node_call(node_id, "solo_im_turn_read_file", {
                        "user_id": user_id, "delivery_id": delivery_id, "path": unquote(parsed.path),
                    }, timeout=12)
                    key = str(len(files))
                    data = base64.b64decode(payload["base64"], validate=True)
                    if len(data) != payload["size"] or len(data) > 5 << 20:
                        return label
                    files.append(ce.FileRef(key, payload["name"], payload["mime"], len(data)))
                    contents[key] = data
                    attempted[url] = True
                except Exception:
                    log.warning("personal IM reply attachment unavailable for %s", delivery_id)
            return "" if attempted[url] else label

        public = _FILE_REF.sub(replace, text).strip()
        if any(not sent for sent in attempted.values()):
            public = (public + "\n\n部分附件未能发送，请在 Beatrice 查看。").strip()
        return public, files, contents

    def finish(self, delivery_id: str, text: str, *, success: bool, send_reply: bool = True) -> None:
        with self.ctx.session() as session:
            records = self._records(session, delivery_id)
            if records is None:
                return
            row, _, inst, user = records
            if row.state != RUNNING or not row.input_json.get(RUNTIME):
                return
            row.state = "sending"
            row.claim_until = int(time.time()) + 300
            # A missing runtime may predate a desktop turn that refreshed the same conversation token.
            if send_reply:
                solo_tokens.revoke(session, user.id, row.session_id)
            data = row.input_json
            quiet = success and data.get("quiet_report", False)
            if quiet:
                text = "已检查，暂无新结果。"
            row.input_json = {**data, RUNTIME: {**data[RUNTIME], "text": text, "success": success, "pending": {}}}
            out = ce.OutboundMessage(**row.route_json, text=self.format_reply(
                session, text or "本轮没有文字回复。", user.id, private=True),
                result="" if data.get("reminder_id") else "chat")
            installation_id = row.installation_id
            node_id, channel_type, user_id = data[RUNTIME]["node_id"], inst.channel_type, user.id
        sent = False
        try:
            if send_reply and not quiet:
                public, files, contents = self._reply_files(node_id, user_id, delivery_id, out.text, channel_type)
                if public:
                    self.engine.supervisor.send(installation_id, dataclasses.replace(out, text=public))
                if files:
                    self.engine.supervisor.call(installation_id, "send_files", out, files, contents.__getitem__)
            sent = send_reply
        except Exception:
            log.warning("personal IM result delivery failed for %s", delivery_id)
        finally:
            with self.ctx.session() as session:
                row = session.get(cm.SoloImDelivery, delivery_id, with_for_update=True)
                if row is not None and row.state == "sending":
                    row.state = "sent" if sent else "failed"
                    data = row.input_json
                    row.input_json = {**data, RUNTIME: {**data[RUNTIME], "sync_at": time.time_ns() // 1_000_000}}
                    parent = session.get(cm.SoloImDelivery, data["reminder_id"]) if data.get("reminder_id") else None
                    if parent is not None:
                        parent.input_json = {**parent.input_json, "last_report": text if success else None,
                                             "report_state": "quiet" if quiet else ("sent" if sent and success else "failed")}

    def record_notice(self, installation_id: str, conversation_id: str, out: ce.OutboundMessage, sent: bool) -> None:
        now = time.time_ns() // 1_000_000
        with self.ctx.session() as session:
            inst = session.get(tm.TeamChannelInstallation, installation_id)
            connection = session.get(cm.SoloImConnection, installation_id)
            if inst is None or connection is None:
                return
            previous = session.scalar(select(cm.SoloImDelivery).where(
                cm.SoloImDelivery.installation_id == installation_id, cm.SoloImDelivery.session_id == conversation_id,
                cm.SoloImDelivery.input_json[RUNTIME]["node_id"].as_string().is_not(None),
            ).order_by(cm.SoloImDelivery.received_at.desc()).limit(1))
            runtime = previous.input_json[RUNTIME] if previous is not None else {
                "node_id": "notice", "channel_type": inst.channel_type, "working_dir": connection.working_dir,
                "engine": connection.engine, "model": (inst.config_json or {}).get("solo_model"),
                "permission_mode": "bypassPermissions", "effort": None,
            }
            notice_id = str(uuid4())
            state = "sent" if sent else "failed"
            session.add(cm.SoloImDelivery(id=notice_id, external_id=notice_id, installation_id=installation_id,
                session_id=conversation_id, state=state, received_at=now,
                route_json={"chat_id": out.chat_id, "thread_id": out.thread_id, "chat_type": out.chat_type,
                            "sender_id": out.sender_id, "sender_name": "", "reply_to": "", "quote": ""},
                input_json={"text": "", "context": "", "stop": False, "media": [],
                            "server_managed": bool(previous and previous.input_json.get("server_managed")),
                            RUNTIME: {**runtime, "text": out.text, "events": [], "pending": {}, "answers": [], "sync_at": now}}))

    @staticmethod
    def _condition_allowed(session, data: dict[str, Any], user_id: str) -> bool:
        from awb_cp.team.core import member_role

        condition = data.get("condition")
        if not condition:
            return True
        space = data["space_id"]
        principals = project_access.member(user_id)
        issue = session.get(tm.TeamIssue, condition.get("issue_id")) if condition.get("issue_id") else None
        run = session.get(tm.TeamRun, condition.get("run_id")) if condition.get("run_id") else None
        pr = session.get(tm.TeamPullRequest, condition.get("pull_request_id")) if condition.get("pull_request_id") else None
        allowed = member_role(session, space, user_id) is not None
        if condition.get("issue_id"):
            allowed = allowed and issue is not None and issue.space_id == space and project_access.allows(
                session, space, issue.project_id, principals)
        elif condition.get("run_id"):
            allowed = allowed and run is not None and run.space_id == space and project_access.allows_run(
                session, run, principals)
        elif condition.get("pull_request_id"):
            from awb_cp.team.chat_wakeups import require_pull_request
            from awb_cp.team.core import TeamError

            try:
                require_pull_request(session, pr, space, principals)
            except TeamError:
                allowed = False
        return allowed

    def _condition_context(self, session, row, user_id: str, now: int) -> str | None:
        from awb_cp.team.chat_wakeups import evaluate_condition

        data = row.input_json
        condition = data.get("condition")
        if not condition:
            return "This instruction was scheduled by the user."
        if not self._condition_allowed(session, data, user_id):
            row.state = "cancelled"
            return None
        if now >= data["deadline"]:
            return "The conversation wakeup expired. Report the current state of " + json.dumps(condition, ensure_ascii=False)
        met, observed = evaluate_condition(session, data["space_id"], condition, project_access.member(user_id), set())
        if not met:
            row.received_at = min(now + 30_000, data["deadline"])
            return None
        description = ("The requested task status transition occurred. Report the observed transition; "
                       "the current status may have changed again. " if condition.get("next_transition") else
                       "The conversation wakeup condition was satisfied. ")
        return description + "Metadata: " + json.dumps(
            {key: value for key, value in observed.items() if key != "excerpt"}, ensure_ascii=False,
        )

    def send_reminders(self) -> None:
        now = int(time.time() * 1000)
        with self.ctx.session() as session:
            ids = list(session.scalars(select(cm.SoloImDelivery.id).where(
                cm.SoloImDelivery.state == REMINDER, cm.SoloImDelivery.received_at <= now,
            ).order_by(cm.SoloImDelivery.received_at).limit(32)))
        for delivery_id in ids:
            with self.ctx.session() as session:
                records = self._records(session, delivery_id)
                if records is None:
                    continue
                row, _, _, user = records
                if row.state != REMINDER or row.received_at > now:
                    continue
                context = self._condition_context(session, row, user.id, now)
                if context is None:
                    continue
                data = row.input_json
                repeat = data["repeat_seconds"]
                if data.get("kind") == "check":
                    if now >= data["deadline"]:
                        repeat = None
                        context = "The periodic conversation wakeup expired. Report the current situation."
                    else:
                        context = ("This is a periodic check requested by the user. Report meaningful changes. "
                                   "When there is nothing new, call solo_im_reminder_checkin to keep the check quiet.")
                if data.get("kind") == "check":
                    ongoing = session.scalar(select(cm.SoloImDelivery.id).where(
                        cm.SoloImDelivery.installation_id == row.installation_id,
                        cm.SoloImDelivery.input_json["reminder_id"].as_string() == row.id,
                        cm.SoloImDelivery.state.in_((QUEUED, RUNNING, "sending")),
                    ).limit(1))
                    if ongoing:
                        row.received_at = now + 30_000
                        continue
                if repeat:
                    interval = repeat * 1000
                    row.received_at += ((now - row.received_at) // interval + 1) * interval
                    if data.get("kind") == "check":
                        row.received_at = min(row.received_at, data["deadline"])
                if row.input_json.get("run_prompt"):
                    next_id = str(uuid4())
                    session.add(cm.SoloImDelivery(id=next_id, installation_id=row.installation_id, external_id=next_id,
                        received_at=now, state=QUEUED, session_id=row.session_id, route_json=row.route_json,
                        input_json={"text": row.input_json["text"], "context": context,
                                    "server_managed": True, "media": [], "stop": False,
                                    "condition": row.input_json.get("condition"), "space_id": row.input_json.get("space_id"),
                                    "reminder_id": row.id}))
                    row.input_json = {**row.input_json, "report_state": "pending"}
                    if not repeat:
                        row.state = "done"
                        if data.get("kind") in ("condition", "check") and now >= data["deadline"]:
                            row.input_json = {**row.input_json, "settled_as": "expired"}
                    continue
                if not repeat:
                    row.state = "sending"
                    row.claim_until = int(time.time()) + 300
                installation = row.installation_id
                conversation_id = row.session_id
                out = ce.OutboundMessage(**row.route_json, text=self.format_reply(
                    session, row.input_json["text"], user.id, private=True), result="")
            sent = False
            try:
                self.engine.supervisor.send(installation, out)
                sent = True
            except Exception:
                log.warning("personal IM reminder delivery failed for %s", delivery_id)
            self.record_notice(installation, conversation_id, out, sent)
            with self.ctx.session() as session:
                row = session.get(cm.SoloImDelivery, delivery_id, with_for_update=True)
                if row is not None:
                    if not repeat and row.state == "sending":
                        row.state = "sent" if sent else "failed"
                    row.input_json = {**row.input_json, "last_report": out.text, "report_state": "sent" if sent else "failed"}

    def tick(self) -> None:
        self.send_reminders()
        with self.ctx.session() as session:
            rows = session.execute(select(cm.SoloImDelivery.id, cm.SoloImDelivery.state).where(
                (cm.SoloImDelivery.state == QUEUED) |
                ((cm.SoloImDelivery.state == RUNNING) & cm.SoloImDelivery.input_json[RUNTIME]["node_id"].as_string().is_not(None)),
            ).order_by(cm.SoloImDelivery.received_at, cm.SoloImDelivery.id).limit(32)).all()
        for delivery_id, state in rows:
            try:
                if state == QUEUED:
                    self._claim(delivery_id)
                else:
                    self._advance(delivery_id)
            except Exception:
                log.exception("could not advance personal IM delivery %s", delivery_id)
