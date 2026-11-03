"""执行桥的产品会话归属；确认归属后才允许启动产生用量的调用。"""
from __future__ import annotations

import json
from typing import Any


class ClaudeUsageContext:
    def __init__(self, store: Any, operator: Any, session_id: str | None = None) -> None:
        self.store, self.operator, self.session_id = store, operator, session_id
        self.sessions: dict[str, str] = {}

    def prepare(self, frame: dict) -> None:
        method = frame.get("method")
        if method not in ("query/start", "session/attach", "query/send"):
            return
        params = frame.get("params") or {}
        if not isinstance(params, dict) or not isinstance(params.get("sessionId"), str) or not params["sessionId"]:
            raise ValueError("sessionId required")
        if method in ("query/start", "session/attach"):
            sid = self.session_id or params.get("awbSessionId")
            if not isinstance(sid, str) or not sid:
                raise ValueError("execution session required")
            self.store.prepare_usage_session(self.operator, sid, "claude")
            self.sessions[params["sessionId"]] = sid
            params["awbSessionId"] = sid
            native = params.get("resumeSdkSessionId")
            if native and not params.get("forkSession"):
                self.store.bind_usage_session(self.operator, sid, native, engine="claude")
                self.store.sync_session_resume(self.operator, sid, "claude", native)
        elif method == "query/send" and params.get("sessionId") not in self.sessions:
            raise ValueError("attach an execution session before sending a message")


class CodexUsageContext:
    def __init__(self, store: Any, operator: Any) -> None:
        self.store, self.operator = store, operator
        self.requests: dict[str, str] = {}

    def prepare(self, frame: dict) -> None:
        method = frame.get("method")
        params = frame.get("params") or {}
        if not isinstance(params, dict):
            raise ValueError("params must be an object")
        sid = params.pop("awbSessionId", None)
        if method in ("thread/start", "thread/resume") or (method == "thread/fork" and sid):
            if not isinstance(sid, str) or not sid:
                raise ValueError("execution session required")
            self.store.prepare_usage_session(self.operator, sid, "codex")
            self.requests[json.dumps(frame.get("id"))] = sid
        elif method in ("turn/start", "thread/compact/start"):
            native = params.get("threadId")
            bound = self.store.metered_session_ids(self.operator.id, [("codex", native)])
            if ("codex", native) not in bound:
                raise ValueError("thread has no execution session; resume it before starting a turn")

    def observe(self, frame: dict) -> None:
        if "method" in frame or "id" not in frame:
            return
        sid = self.requests.pop(json.dumps(frame["id"]), None)
        if sid and "result" in frame:
            native = frame["result"]["thread"]["id"]
            self.store.bind_usage_session(self.operator, sid, native, engine="codex")
            self.store.sync_session_resume(self.operator, sid, "codex", native)
