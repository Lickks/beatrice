"""导入的本机会话：T-12 别处生成的原生会话记录放进 Server 引擎目录，按编号续接。

桌面「任务导入」把本机 Codex rollout / Claude transcript 原样放到 Server 上该引擎的目录，
再让 Server 会话按原生编号续接；这条守的是续接本身：记录不是这台 Server 上的引擎写的
（编号没见过、cwd 还是 Windows 路径），引擎照样认。先在 Server 上真跑一轮拿到一份真实
格式的记录，换掉编号和 cwd 当作「外来」的那份放回去。两份记录与 T-03 一样是引擎自己的
会话记录，对外接口删不掉，留给 lab 每周重建清理。

只经 ``/fs/operator/get``、``/fs/operator/put`` 与 ``/cc-mgr``、``/codex-app-server`` 驱动。
"""

from __future__ import annotations

import json
import re
import time
import uuid
from typing import Callable
from urllib.parse import quote

import pytest

from bridge import ClaudeBridge, CodexBridge, pick_cheap_model, retry_on_disconnect
from lab import Node, acc_name, http

CLAUDE_BIN = "/usr/local/bin/claude"


def _cwd_for(me: Node, workspace_name: str) -> str:
    personal_root = me.must("whoami")["personal_root"]
    return f"{personal_root}/workspaces/{workspace_name}"


def _multipart_put(me: Node, path: str, data: bytes) -> None:
    boundary = "AccT12Bound"
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="path"\r\n\r\n{path}\r\n'
        f'--{boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\nfalse\r\n'
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="t.jsonl"\r\n'
        "Content-Type: application/octet-stream\r\n\r\n"
    ).encode() + data + f"\r\n--{boundary}--\r\n".encode()
    r = http(
        "POST",
        f"{me.url}/fs/operator/put",
        data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        token=me.token,
    )
    assert r.ok, f"放入会话记录失败：{r.status} {r.body!r:.300}"


def _operator_read(me: Node, path: str) -> str:
    r = http("GET", f"{me.url}/fs/operator/get?path={quote(path)}", token=me.token)
    assert r.status == 200, f"读不到会话记录 {path}：{r.status} {r.body!r:.300}"
    return r.body.decode("utf-8") if isinstance(r.body, bytes) else str(r.body)


def _as_foreign(text: str, rewrite: Callable[[dict], None]) -> bytes:
    lines = []
    for raw in text.splitlines():
        if not raw.strip():
            continue
        obj = json.loads(raw)
        rewrite(obj)
        lines.append(json.dumps(obj, ensure_ascii=False))
    return ("\n".join(lines) + "\n").encode("utf-8")


@pytest.mark.case("T-12")
@pytest.mark.weekly
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t12_foreign_native_transcript_resumes_by_id(me: Node, workspace: str, engine: str) -> None:
    cwd = _cwd_for(me, workspace)
    engine_home = f"{me.must('whoami')['personal_root']}/home/.xdt-server/v1/" + (
        "claude-home" if engine == "claude" else "codex-home"
    )
    sentinel = acc_name("t12").upper()
    foreign_id = str(uuid.uuid4())
    remember = (
        f"Remember this reference code for later: {sentinel}. Reply with exactly OK and "
        "nothing else. Do not run any commands."
    )
    ask = (
        "What was the reference code I told you earlier? Reply with exactly that code and "
        "nothing else. Do not run any commands."
    )

    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")

        def run(prompt: str, resume: str | None) -> dict:
            b = ClaudeBridge(me.url, me.token)
            try:
                b.hello()
                b.start(
                    session_id=acc_name("sess"),
                    cwd=cwd,
                    model=model,
                    permission_mode="bypassPermissions",
                    resume_sdk_session_id=resume,
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                )
                b.send_text(prompt)
                turn = b.drain_turn(timeout=90.0)
                b.close_query()
                return turn
            finally:
                b.close()

        first = retry_on_disconnect(lambda: run(remember, None))
        original_id = next(
            (m.get("session_id") for m in first["messages"]
             if m.get("type") == "system" and m.get("subtype") == "init"),
            None,
        )
        assert original_id, f"没有从 init 事件拿到 SDK session_id：{first['messages']!r:.300}"
        project_dir = f"{engine_home}/projects/{re.sub(r'[^a-zA-Z0-9]', '-', cwd)}"
        original = f"{project_dir}/{original_id}.jsonl"

        def rewrite(obj: dict) -> None:
            if "sessionId" in obj:
                obj["sessionId"] = foreign_id
            if "cwd" in obj:
                obj["cwd"] = "D:\\HiFox"

        target = f"{project_dir}/{foreign_id}.jsonl"
        _multipart_put(me, target, _as_foreign(_operator_read(me, original), rewrite))
        turn = retry_on_disconnect(lambda: run(ask, foreign_id))
    else:
        model = pick_cheap_model(me, "codex")

        def first() -> str:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                started = b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access")
                b.turn_start(remember)
                turn = b.drain_turn(timeout=90.0)
                assert turn["status"] == "completed", f"第一轮未正常结束：{turn['raw_turn']!r:.300}"
                rollout = (started.get("thread") or {}).get("path")
                assert rollout, f"thread/start 没有返回 rollout 路径：{started!r:.300}"
                return rollout
            finally:
                b.close()

        original = retry_on_disconnect(first)

        def rewrite(obj: dict) -> None:
            if obj.get("type") == "session_meta":
                obj["payload"]["id"] = foreign_id
                obj["payload"]["cwd"] = "D:\\HiFox"

        stamp = time.strftime("%Y-%m-%dT%H-%M-%S", time.gmtime())
        target = f"{engine_home}/sessions/{stamp[:4]}/{stamp[5:7]}/{stamp[8:10]}/rollout-{stamp}-{foreign_id}.jsonl"
        _multipart_put(me, target, _as_foreign(_operator_read(me, original), rewrite))

        def resumed() -> dict:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                b.thread_resume(foreign_id, cwd=cwd, approval_policy="never", sandbox="danger-full-access")
                b.turn_start(ask)
                return b.drain_turn(timeout=90.0)
            finally:
                b.close()

        turn = retry_on_disconnect(resumed)
        assert turn["status"] == "completed", f"续接那一轮未正常结束：{turn['raw_turn']!r:.300}"

    assert sentinel in turn["text"], f"按外来记录续接后 agent 记不起哨兵：{turn['text']!r:.300}"
