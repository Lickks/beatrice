"""第 6 项节点侧：引擎驱动对 cc-mgr / codex app-server 协议的用法（用假 daemon 驱动）。"""

from __future__ import annotations

import json
import os
import socket
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace

from awb_node.team.engines import ClaudeTurn, CodexTurn, TurnRequest, classify_error


class Sink:
    def __init__(self) -> None:
        self.messages: list[dict] = []
        self.sessions: list[str] = []

    def message(self, type, **kw):  # noqa: A002, ANN001, ANN003
        self.messages.append({"type": type, **kw})

    def session(self, sid):  # noqa: ANN001
        self.sessions.append(sid)


def req(**kw) -> TurnRequest:  # noqa: ANN003
    base = dict(session_key="team-run1", cwd="/w", model="m", prompt="do it", brief="BRIEF", env={"PATH": "/bin"},
                mcp_servers={"beatrice_team": {"command": "python3", "args": ["x.py"], "env": {"T": "1"}}})
    base.update(kw)
    return TurnRequest(**base)


class FakeCcMgr:
    """最小 cc-mgr：hello / query/start / query/send / query/close，回放一轮 SDK 事件。"""

    def __init__(self, *, steer_followup: bool = False) -> None:
        self.tmp = tempfile.mkdtemp()
        self.path = Path(self.tmp) / "cc.sock"
        self.received: list[dict] = []
        self.steer_followup = steer_followup
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(str(self.path))
        self.server.listen(1)
        threading.Thread(target=self._serve, daemon=True).start()

    def ensure_daemon(self, op):  # noqa: ANN001
        return self.path

    def _serve(self) -> None:
        conn, _ = self.server.accept()
        buf = b""
        sends = 0

        def send(obj):  # noqa: ANN001
            conn.sendall(json.dumps(obj).encode() + b"\n")

        def event(message):  # noqa: ANN001
            send({"type": "notification", "method": "query/event",
                  "params": {"sessionId": "team-run1", "seq": 1, "message": message}})

        while True:
            chunk = conn.recv(65536)
            if not chunk:
                return
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                msg = json.loads(line)
                self.received.append(msg)
                if msg.get("type") == "response":
                    continue
                send({"type": "response", "id": msg["id"], "result": {"ok": True}})
                if msg["method"] == "query/start":
                    event({"type": "system", "subtype": "init", "session_id": "sdk-123"})
                if msg["method"] == "query/send":
                    sends += 1
                    if sends == 1:
                        send({"type": "request", "id": 900, "method": "approval/request",
                              "params": {"sessionId": "team-run1", "kind": "permission", "toolName": "Bash"}})
                        event({"type": "assistant", "message": {"content": [
                            {"type": "text", "text": "working"},
                            {"type": "tool_use", "id": "tu1", "name": "Bash", "input": {"command": "ls"}}]}})
                        event({"type": "user", "message": {"content": [
                            {"type": "tool_result", "tool_use_id": "tu1", "content": [{"type": "text", "text": "a.txt"}]}]}})
                        if not self.steer_followup:
                            event({"type": "result", "subtype": "success", "result": "final", "session_id": "sdk-123",
                                   "usage": {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 2},
                                   "total_cost_usd": 0.01})
                    elif sends == 2:
                        event({"type": "assistant", "message": {"content": [{"type": "text", "text": "steered"}]}})
                        event({"type": "result", "subtype": "success", "result": "after steer", "session_id": "sdk-123",
                               "usage": {"input_tokens": 1, "output_tokens": 1}})


def test_claude_turn_drives_ccmgr_and_collects_events() -> None:
    fake = FakeCcMgr()
    sink = Sink()
    result = ClaudeTurn(ccmgr=fake, operator=SimpleNamespace(id="op"), req=req(resume_id="old"), sink=sink).run()
    assert result.failure_reason is None and result.output == "final" and result.session_id == "sdk-123"
    assert result.usage["input_tokens"] == 10 and result.usage["cache_read_tokens"] == 2
    start = next(m for m in fake.received if m.get("method") == "query/start")["params"]
    assert start["permissionMode"] == "bypassPermissions" and start["resumeSdkSessionId"] == "old"
    assert start["systemPrompt"] == {"type": "preset", "preset": "claude_code", "append": "BRIEF"}
    assert start["mcpServers"]["beatrice_team"]["type"] == "stdio"
    assert start["extraOptions"]["settings"]["autoMemoryEnabled"] is False
    approval = next(m for m in fake.received if m.get("type") == "response" and m.get("id") == 900)
    assert approval["result"]["behavior"] == "allow"
    types = [m["type"] for m in sink.messages]
    assert types == ["text", "tool_use", "tool_result"] and sink.sessions == ["sdk-123"]
    assert any(m.get("method") == "query/close" for m in fake.received)


def test_claude_steer_waits_for_followup_result() -> None:
    fake = FakeCcMgr(steer_followup=True)
    sink = Sink()
    turn = ClaudeTurn(ccmgr=fake, operator=SimpleNamespace(id="op"), req=req(), sink=sink)
    out: dict = {}
    t = threading.Thread(target=lambda: out.setdefault("r", turn.run()))
    t.start()
    deadline = time.time() + 5
    while not any(m["type"] == "tool_result" for m in sink.messages) and time.time() < deadline:
        time.sleep(0.05)
    assert turn.steer("[ADDITIONAL GUIDANCE] more")
    t.join(15)
    assert out["r"].output == "after steer"
    sends = [m for m in fake.received if m.get("method") == "query/send"]
    assert sends[1]["params"]["message"]["message"]["content"] == "[ADDITIONAL GUIDANCE] more"


def test_codex_turn_drives_app_server() -> None:
    from websockets.sync.server import unix_serve

    tmp = tempfile.mkdtemp()
    path = os.path.join(tmp, "codex.sock")
    received: list[dict] = []

    def handler(ws):  # noqa: ANN001
        for raw in ws:
            msg = json.loads(raw)
            received.append(msg)
            if "method" not in msg:
                continue
            method = msg["method"]
            if method == "thread/resume":
                ws.send(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "error": {"message": "no rollout found"}}))
                continue
            result: dict = {}
            if method == "thread/start":
                result = {"thread": {"id": "th-1"}}
            if method == "turn/start":
                result = {"turn": {"id": "turn-1"}}
            ws.send(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}))
            if method == "turn/start":
                ws.send(json.dumps({"jsonrpc": "2.0", "id": 77, "method": "account/chatgptAuthTokens/refresh", "params": {}}))
                ws.send(json.dumps({"method": "item/completed", "params": {"threadId": "th-1", "item": {
                    "type": "commandExecution", "id": "c1", "command": "ls", "aggregatedOutput": "a.txt"}}}))
                ws.send(json.dumps({"method": "item/completed", "params": {"threadId": "th-1", "item": {
                    "type": "agentMessage", "id": "m1", "text": "codex done"}}}))
                ws.send(json.dumps({"method": "thread/tokenUsage/updated", "params": {"threadId": "th-1", "turnId": "turn-1",
                    "tokenUsage": {"last": {"inputTokens": 30, "cachedInputTokens": 10, "outputTokens": 7}}}}))
                ws.send(json.dumps({"method": "turn/completed", "params": {"threadId": "th-1",
                                                                           "turn": {"id": "turn-1", "status": "completed"}}}))

    server = unix_serve(handler, path, compression=None)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    codex = SimpleNamespace(ensure_daemon=lambda op: None, control_socket=lambda op_id: Path(path),
                            _refreshed_tokens=lambda op_id: {"accessToken": "x"})
    sink = Sink()
    result = CodexTurn(codex=codex, operator=SimpleNamespace(id="op"), req=req(resume_id="th-old"), sink=sink,
                       shell_env={"PATH": "/bin", "GITLAB_TOKEN": "g"}).run()
    server.shutdown()
    assert result.failure_reason is None and result.output == "codex done" and result.session_id == "th-1"
    assert result.usage == {"input_tokens": 20, "output_tokens": 7, "cache_read_tokens": 10,
                            "cache_creation_tokens": 0, "cost_usd": 0.0}
    start = next(m for m in received if m.get("method") == "thread/start")["params"]
    assert start["approvalPolicy"] == "never" and start["sandbox"] == "danger-full-access"
    assert start["config"]["mcp_servers.beatrice_team.command"] == "python3"
    assert start["config"]["shell_environment_policy"]["set"]["GITLAB_TOKEN"] == "g"
    assert start["developerInstructions"] == "BRIEF"
    refresh = next(m for m in received if m.get("id") == 77 and "result" in m)
    assert refresh["result"] == {"accessToken": "x"}
    assert [m["type"] for m in sink.messages] == ["tool_use", "tool_result", "text"]


def test_classify_error() -> None:
    assert classify_error("API Error: 529 overloaded") == "agent_error.provider_capacity_or_rate_limit"
    assert classify_error("socket hang up") == "agent_error.provider_network"
    assert classify_error("weird") == "agent_error.unknown"
    # 余额不足带着 403：归额度不足，不是认证失败
    assert classify_error("Failed to authenticate. API Error: 403 Insufficient account balance") == "agent_error.provider_quota_limit"
    assert classify_error("403 余额不足") == "agent_error.provider_quota_limit"
    assert classify_error("API Error: 403 forbidden") == "agent_error.provider_auth_or_access"
    assert classify_error("401 invalid x-api-key") == "agent_error.provider_auth_or_access"
