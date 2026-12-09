"""Node-admin entry points for personal IM turns executed as the bound operator."""

from __future__ import annotations

import base64
import logging
import mimetypes
import re
import threading
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import UUID, uuid5

from awb_common.engine import VALID_ENGINES
from awb_common.engine.models import list_models
from awb_common.node_ops import NodeOpsError
from awb_common.store.types import AuthContext
from awb_node.team.employee_ops import node_router
from awb_node.team.engines import EngineError, TurnRequest, TurnResult, claude_executable_options, make_turn

log = logging.getLogger(__name__)
SESSION_NAMESPACE = UUID("92da6b06-e8c0-41a4-8671-d45238ac57c6")
MAX_ACTIVE = 16
MAX_EVENTS = 256
RESULT_TTL = 3600
BRIEF = (
    "You are Beatrice in a personal IM conversation. Act as the authenticated user. "
    "For team spaces, projects, tasks, and existing digital employees, discover and use beatrice_team. "
    "Resolve the intended team space and existing assignee before creating a task. "
    "If asked to report a new task's outcome in this private conversation, set issue_create.notify_in_im. "
    "For any reminder or follow-up to the user in this private chat, use solo_im_reminder_create. "
    "Example: 任务进待验收时在这里告诉我 means pass the team space and a status condition to solo_im_reminder_create. "
    "For the next entry after leaving the current status, set condition.next_transition=true. Preserve the user's "
    "chosen option across answers to clarification questions. Use issue_wakeup_create only when the user explicitly "
    "asks a named digital employee to run on the task when it fires. An existing assignee is not such a request. "
    "Confirm a personal follow-up only after the tool returns its id. "
    "To send an output file in Weaver, use [name](xdt-file:///absolute/path/in/the/current/workspace). "
    "For a relative reminder time such as tomorrow morning, use the current time below and the user's "
    "timezone from user_profile_get. If the intended timezone is unclear, ask before scheduling. "
    "Do not start an unrelated collaboration or create a worker to replace a team assignee."
)


@dataclass
class Execution:
    operator_id: str
    session_id: str
    lock: threading.Lock = field(default_factory=threading.Lock)
    events: list[dict[str, Any]] = field(default_factory=list)
    pending: dict[str, tuple[Any, dict[str, Any]]] = field(default_factory=dict)
    turn: Any = None
    stopped: bool = False
    result: TurnResult | None = None
    finished_at: float | None = None
    cwd: str | None = None

    def message(self, type: str, *, tool: str = "", call_id: str = "", content: str = "",
                input: Any = None, output: str = "") -> None:
        if type != "tool_use":
            return
        detail = ""
        if "beatrice_team" in tool and isinstance(input, dict):
            operation = input.get("name")
            args = input.get("args")
            if operation == "space_list":
                detail = "查询可访问的团队空间"
            elif operation == "employee_list":
                detail = "查询团队空间里的数字员工"
            elif operation == "issue_create":
                detail = "创建团队任务"
            elif operation == "solo_im_reminder_create":
                detail = "创建个人对话跟进"
            if detail and isinstance(args, dict):
                space = args.get("space")
                if isinstance(space, str) and space:
                    detail += f" · {space[:80]}"
        with self.lock:
            if len(self.events) < MAX_EVENTS:
                self.events.append({"type": type, "tool": tool[:128], "call_id": call_id[:128], "content": detail})

    on_session: Any = None

    def session(self, session_id: str) -> None:
        if self.on_session is not None:
            self.on_session(session_id)

    def raw_event(self, _event: dict[str, Any], *, direction: str = "inbound") -> None:
        pass

    def interaction(self, request_id: Any, kind: str, request: dict[str, Any], *, status: str) -> None:
        with self.lock:
            if status == "pending":
                self.pending[str(request_id)] = (request_id, {"kind": kind, "request": request})
            else:
                self.pending.pop(str(request_id), None)

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            return {"events": list(self.events), "pending": {key: value for key, (_, value) in self.pending.items()},
                    "result": asdict(self.result) if self.result is not None else None}


def admin_handlers(node_ops: Any) -> dict[str, Any]:
    jobs: dict[str, Execution] = {}
    guard = threading.Lock()

    def operator(params: dict[str, Any]) -> Any:
        user_id = params.get("user_id")
        op = node_ops.store.get_operator_by_name(user_id) if isinstance(user_id, str) else None
        if op is None or not op.active:
            raise NodeOpsError("personal IM operator unavailable", "not_found")
        return op

    def key(params: dict[str, Any], name: str) -> str:
        try:
            return str(UUID(params[name]))
        except (AttributeError, KeyError, TypeError, ValueError) as exc:
            raise NodeOpsError(f"invalid {name}", "bad_params") from exc

    def lookup(params: dict[str, Any]) -> Execution:
        op = operator(params)
        delivery_id = key(params, "delivery_id")
        with guard:
            job = jobs.get(delivery_id)
            if job is None or job.operator_id != op.id:
                raise NodeOpsError("personal IM delivery not found", "not_found")
            return job

    def run(job: Execution, op: Any, params: dict[str, Any]) -> None:
        result = TurnResult(failure_reason="environment_prepare_failed")
        store = node_ops.store
        engine = params["engine"]
        try:
            from awb_common.isolation import ensure_os_tree

            ensure_os_tree(op, node_ops.settings)
            router = node_router(node_ops)
            auth = AuthContext(kind="operator", operator=op)
            if router.quota_status(auth, {})["exceeded"]:
                raise EngineError("personal quota exhausted", "quota.window_exhausted")
            workspace_name = params["workspace"]
            workspace = store.get_workspace(op, workspace_name)
            if workspace is None and workspace_name == "default":
                workspace = store.create_workspace(op, "default")
            cwd = str(router._workspace_root(auth, {"workspace": workspace_name}))
            if workspace is None or workspace.name.startswith("team-chat-"):
                raise EngineError("personal workspace unavailable", "environment_prepare_failed")
            session = store.get_session(op, job.session_id)
            if session is None:
                session = store.create_session(op, workspace, title="[IM]", engine=engine, session_id=job.session_id)
            if session["workspace_path"] != str(workspace.path) or session["engine"] != engine:
                raise EngineError("workspace or engine changed; start a new IM conversation", "environment_prepare_failed")
            catalog = list_models(operator=op, engine=engine)
            models = {item["id"]: item for item in catalog.get("models") or [] if item.get("id")}
            model = params["model"] or catalog.get("default_model") or next(iter(models), None)
            if model not in models:
                raise EngineError("configured IM model is unavailable", "agent_error.model_not_found_or_unavailable")
            efforts = models[model].get("efforts") or []
            effort = params["effort"]
            if effort and effort not in efforts:
                raise EngineError("configured IM reasoning effort is unavailable", "solo_im_effort_unavailable")
            if not effort and models[model].get("default_effort") in efforts:
                effort = models[model]["default_effort"]
            mcp = {}
            if params["team_token"]:
                router.team_solo_attach(auth, {"session_id": params["conversation_id"], "token": params["team_token"]})
                mcp["beatrice_team"] = {"command": "python3", "args": [
                    "/opt/awb/libexec/awb-team-mcp.py", "--session", params["conversation_id"],
                ]}
            attachments = []
            for index, media in enumerate(params.get("media", [])):
                filename = re.sub(r"[\\/\x00-\x1f]", "_", media["name"]).strip(". ")[:100] or "attachment"
                path = f"uploads/im/{params['delivery_id']}/{index + 1}-{filename}"
                router.fs_write_bytes(auth, {"workspace": workspace_name, "path": path,
                                             "content_base64": media["base64"]})
                attachments.append(f"- {path}")
            prompt = params["prompt"]
            if attachments:
                prompt += "\n\nFiles supplied with this message in the current workspace:\n" + "\n".join(attachments)
            now = datetime.now(timezone.utc).isoformat(timespec="seconds")
            req = TurnRequest(session_key=job.session_id, awb_session_id=job.session_id, cwd=cwd, model=model,
                              prompt=prompt, brief=f"{BRIEF} Current UTC time: {now}.", env={}, mcp_servers=mcp,
                              resume_id=session["resume_id"], chat_id=params["conversation_id"],
                              effort=effort, permission_mode=params["permission_mode"],
                              extra_options=claude_executable_options() if engine == "claude" else {})
            job.on_session = lambda native_id: store.bind_usage_session(op, job.session_id, native_id, engine=engine)
            turn = make_turn(engine, ccmgr=node_ops.ccmgr, codex=node_ops.codex, operator=op,
                             req=req, sink=job, shell_env={})
            with job.lock:
                if job.stopped:
                    raise EngineError("stopped", "cancelled")
                job.turn = turn
                job.cwd = cwd
            result = turn.run()
            result.output = result.output[:190_000]
            if result.session_id:
                store.update_session(job.session_id, resume_id=result.session_id, operator_id=op.id)
        except EngineError as error:
            log.warning("personal IM execution rejected for %s: %s", job.session_id, error.reason)
            result = TurnResult(failure_reason=error.reason)
        except Exception:
            # Provider and filesystem diagnostics go to node logs, not external conversations.
            log.exception("personal IM execution failed for %s", job.session_id)
        finally:
            if result.failure_reason:
                log.warning("personal IM execution ended for %s: %s", job.session_id, result.failure_reason)
            with job.lock:
                job.result = result
                job.finished_at = time.monotonic()
                job.pending.clear()

    def start(params: dict[str, Any]) -> dict[str, Any]:
        op = operator(params)
        delivery_id = key(params, "delivery_id")
        conversation_id = key(params, "conversation_id")
        session_id = str(uuid5(SESSION_NAMESPACE, f"{op.id}:{conversation_id}"))
        engine = params.get("engine")
        mode = params.get("permission_mode")
        if (engine not in VALID_ENGINES or mode not in {"ask", "acceptEdits", "auto", "bypassPermissions"}
                or (engine == "codex" and mode == "acceptEdits")):
            raise NodeOpsError("invalid engine or permission mode", "bad_params")
        for name, max_length in (("workspace", 256), ("model", 256), ("effort", 64), ("prompt", 190_000), ("team_token", 512)):
            if not isinstance(params.get(name), str) or len(params[name]) > max_length:
                raise NodeOpsError(f"invalid {name}", "bad_params")
        media = params.get("media", [])
        if (not isinstance(media, list) or len(media) > 32
                or any(not isinstance(item, dict) or not isinstance(item.get("name"), str)
                       or not isinstance(item.get("base64"), str) or len(item["name"]) > 255 for item in media)
                or sum(len(item["base64"]) for item in media) > ((20 << 20) // 3 + 32) * 4):
            raise NodeOpsError("invalid IM attachments", "bad_params")
        with guard:
            cutoff = time.monotonic() - RESULT_TTL
            for old_id, old in list(jobs.items()):
                if old.finished_at is not None and old.finished_at < cutoff:
                    del jobs[old_id]
            if existing := jobs.get(delivery_id):
                if existing.operator_id != op.id or existing.session_id != session_id:
                    raise NodeOpsError("personal IM delivery already bound", "bad_params")
                return {"accepted": True}
            active = [job for job in jobs.values() if job.finished_at is None]
            if len(active) >= MAX_ACTIVE or any(job.session_id == session_id for job in active):
                raise NodeOpsError("personal IM execution busy", "solo_im_busy")
            job = jobs[delivery_id] = Execution(op.id, session_id)
            threading.Thread(target=run, args=(job, op, {**params, "conversation_id": conversation_id}),
                             name=f"solo-im-{delivery_id[-8:]}", daemon=True).start()
        return {"accepted": True}

    def status(params: dict[str, Any]) -> dict[str, Any]:
        return lookup(params).snapshot()

    def stop(params: dict[str, Any]) -> dict[str, Any]:
        job = lookup(params)
        with job.lock:
            job.stopped = True
            turn = job.turn
        if turn is not None and job.finished_at is None:
            turn.interrupt()
        return {"stopped": True}

    def reply(params: dict[str, Any]) -> dict[str, Any]:
        job = lookup(params)
        with job.lock:
            pending = job.pending.get(params.get("request_id") or "")
            turn = job.turn
        if pending is None or turn is None:
            raise NodeOpsError("personal IM interaction not pending", "not_found")
        try:
            return turn.reply(pending[0], params.get("response"))
        except EngineError as exc:
            raise NodeOpsError(str(exc), exc.reason) from exc

    def read_file(params: dict[str, Any]) -> dict[str, Any]:
        from awb_node.team.chat_files import open_chat_file

        job = lookup(params)
        op = operator(params)
        with job.lock:
            path = params.get("path")
            if (job.result is None or not job.cwd or not isinstance(path, str)
                    or len(path) > 1024 or not Path(path).is_absolute()):
                raise NodeOpsError("invalid delivery file", "bad_params")
            root = Path(job.cwd)
        limit = 5 << 20
        try:
            stream, size, filename = open_chat_file(root, path, owner_uid=op.unix_uid)
            with stream:
                if size > limit:
                    raise ValueError("file exceeds size limit")
                data = stream.read(limit + 1)
                if len(data) > limit:
                    raise ValueError("file exceeds size limit")
        except (OSError, ValueError) as exc:
            raise NodeOpsError("delivery file unavailable", "not_found") from exc
        return {"name": filename, "mime": mimetypes.guess_type(filename)[0] or "application/octet-stream",
                "size": len(data), "base64": base64.b64encode(data).decode("ascii")}

    return {"solo_im_turn_start": start, "solo_im_turn_status": status,
            "solo_im_turn_stop": stop, "solo_im_turn_reply": reply, "solo_im_turn_read_file": read_file}
