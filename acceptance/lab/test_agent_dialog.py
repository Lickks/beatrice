"""Agent 对话：T-01 ~ T-09。

只经 `/cc-mgr`（Claude）与 `/codex-app-server`（Codex）两条 WebSocket 驱动，站在
桌面客户端的位置：bridge.py 里的 ClaudeBridge / CodexBridge 是唯一的产品接口。
"""

from __future__ import annotations

import time

import pytest

from bridge import (
    BridgeError,
    BridgeTimeout,
    ClaudeBridge,
    CodexBridge,
    pick_cheap_model,
    retry_on_disconnect,
)
from lab import Node, acc_name

CLAUDE_BIN = "/usr/local/bin/claude"


def _cwd_for(me: Node, workspace_name: str) -> str:
    personal_root = me.must("whoami")["personal_root"]
    return f"{personal_root}/workspaces/{workspace_name}"


def _write_probe_claude(me: Node, cwd: str, model: str, sentinel: str, fname: str, *, timeout: float = 90.0) -> dict:
    def once() -> dict:
        b = ClaudeBridge(me.url, me.token)
        try:
            b.hello()
            b.start(
                session_id=acc_name("sess"),
                cwd=cwd,
                model=model,
                permission_mode="bypassPermissions",
                extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
            )
            b.send_text(
                f"Use the Write tool to create a file named {fname} in the current "
                f"directory whose only content is the single line {sentinel}. Then "
                f"reply with exactly {sentinel} and nothing else."
            )
            turn = b.drain_turn(timeout=timeout)
            b.close_query()
            return turn
        finally:
            b.close()

    return retry_on_disconnect(once)


def _write_probe_codex(me: Node, cwd: str, model: str, sentinel: str, fname: str, *, timeout: float = 120.0) -> dict:
    def once() -> dict:
        b = CodexBridge(me.url, me.token)
        try:
            b.initialize()
            b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access")
            b.turn_start(
                f"Create a file named {fname} in the current directory whose only "
                f"content is the line {sentinel}. Then reply with exactly {sentinel} "
                f"and nothing else."
            )
            turn = b.drain_turn(timeout=timeout)
            return turn
        finally:
            b.close()

    return retry_on_disconnect(once)


# =============================================================================
# T-01 [双][快] —— agent 写带哨兵内容的文件，从 Server 读回核对内容。
# =============================================================================


@pytest.mark.case("T-01")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t01_write_file_content_verified_from_server(me: Node, workspace: str, engine: str) -> None:
    cwd = _cwd_for(me, workspace)
    sentinel = acc_name("t01").upper()
    fname = f"acc-t01-{engine}.txt"

    t0 = time.monotonic()
    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")
        turn = _write_probe_claude(me, cwd, model, sentinel, fname, timeout=60.0)
        assert sentinel in turn["text"], f"assistant 没有复述哨兵，实际文本：{turn['text']!r:.300}"
    else:
        model = pick_cheap_model(me, "codex")
        turn = _write_probe_codex(me, cwd, model, sentinel, fname, timeout=110.0)
        assert turn["status"] == "completed", f"codex 轮未正常结束：{turn['raw_turn']!r:.300}"
        assert sentinel in turn["text"], f"assistant 没有复述哨兵，实际文本：{turn['text']!r:.300}"
    elapsed = time.monotonic() - t0

    # 关键：不信 agent 自述，从 Server（fs_read）读回真实文件内容核对。
    content = me.must("fs_read", {"workspace": workspace, "path": fname})
    assert sentinel in content["content"], f"Server 上的文件内容不含哨兵：{content!r:.300}"
    print(f"T-01[{engine}] elapsed={elapsed:.1f}s")


# =============================================================================
# T-02 [每周档；只验 Claude] —— 指定模型 X，事件里 message.model == X。
# =============================================================================


@pytest.mark.case("T-02")
@pytest.mark.weekly
def test_t02_specified_model_is_actually_used(me: Node, workspace: str) -> None:
    cwd = _cwd_for(me, workspace)
    model = pick_cheap_model(me, "claude-code")

    def once() -> dict:
        b = ClaudeBridge(me.url, me.token)
        try:
            b.hello()
            b.start(
                session_id=acc_name("sess"),
                cwd=cwd,
                model=model,
                permission_mode="bypassPermissions",
                extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
            )
            b.send_text("Reply with exactly OK and nothing else.")
            turn = b.drain_turn(timeout=60.0)
            b.close_query()
            return turn
        finally:
            b.close()

    turn = retry_on_disconnect(once)
    assistant_models = {
        (m.get("message") or {}).get("model")
        for m in turn["messages"]
        if m.get("type") == "assistant"
    }
    assert assistant_models, f"这一轮没有 assistant 消息：{turn['messages']!r:.300}"
    assert assistant_models == {model}, f"实际用的模型是 {assistant_models}，指定的是 {model!r}"


# =============================================================================
# T-03 [周][双] —— 断开后 resume，追问上一轮的固定内容 → agent 能复述。
# =============================================================================


@pytest.mark.case("T-03")
@pytest.mark.weekly
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t03_resume_recalls_previous_turn(me: Node, workspace: str, engine: str) -> None:
    cwd = _cwd_for(me, workspace)
    sentinel = acc_name("t03").upper()

    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")

        def first() -> tuple[dict, str]:
            b = ClaudeBridge(me.url, me.token)
            try:
                b.hello()
                b.start(
                    session_id=acc_name("sess"),
                    cwd=cwd,
                    model=model,
                    permission_mode="bypassPermissions",
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                )
                b.send_text(
                    f"Remember this reference code for later: {sentinel}. Reply with "
                    f"exactly OK and nothing else."
                )
                turn = b.drain_turn(timeout=60.0)
                sdk_session_id = None
                for m in turn["messages"]:
                    if m.get("type") == "system" and m.get("subtype") == "init":
                        sdk_session_id = m.get("session_id")
                b.close_query()
                assert sdk_session_id, f"没有从 init 事件拿到 SDK session_id：{turn['messages']!r:.300}"
                return turn, sdk_session_id
            finally:
                b.close()

        _, sdk_session_id = retry_on_disconnect(first)

        def resumed() -> dict:
            b = ClaudeBridge(me.url, me.token)
            try:
                b.hello()
                b.start(
                    session_id=acc_name("sess"),
                    cwd=cwd,
                    model=model,
                    permission_mode="bypassPermissions",
                    resume_sdk_session_id=sdk_session_id,
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                )
                b.send_text("What was the reference code I told you earlier? Reply with exactly that code and nothing else.")
                turn = b.drain_turn(timeout=60.0)
                b.close_query()
                return turn
            finally:
                b.close()

        turn2 = retry_on_disconnect(resumed)
        assert sentinel in turn2["text"], f"resume 后 agent 记不起哨兵：{turn2['text']!r:.300}"
    else:
        model = pick_cheap_model(me, "codex")

        def first() -> str:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access")
                thread_id = b.thread_id
                b.turn_start(
                    f"Remember this reference code for later: {sentinel}. Reply with "
                    f"exactly OK and nothing else. Do not run any commands."
                )
                turn = b.drain_turn(timeout=90.0)
                assert turn["status"] == "completed", f"第一轮未正常结束：{turn['raw_turn']!r:.300}"
                return thread_id
            finally:
                b.close()

        thread_id = retry_on_disconnect(first)

        def resumed() -> dict:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                b.thread_resume(thread_id, cwd=cwd, approval_policy="never", sandbox="danger-full-access")
                b.turn_start(
                    "What was the reference code I told you earlier? Reply with exactly "
                    "that code and nothing else. Do not run any commands."
                )
                turn = b.drain_turn(timeout=90.0)
                return turn
            finally:
                b.close()

        turn2 = retry_on_disconnect(resumed)
        assert sentinel in turn2["text"], f"resume 后 agent 记不起哨兵：{turn2['text']!r:.300}"


# =============================================================================
# T-20 [快][双] —— 只登记引擎会话号、不发用量上报 → resume_id 已写入，能 resume 回来。
# =============================================================================


def _resume_id_after_bind(me: Node, sid: str, engine_session_id: str) -> str:
    me.must("usage_bind", {"session_id": sid, "engine_session_id": engine_session_id})
    resume_id = me.must("session_get", {"session_id": sid}).get("resume_id")
    assert resume_id == engine_session_id, f"usage_bind 后 resume_id 应是引擎会话号：{resume_id!r}"
    return resume_id


@pytest.mark.case("T-20")
def test_t20_claude_resume_without_usage_report(me: Node, workspace: str) -> None:
    from test_server_metering import _claude_engine_session_id

    cwd = _cwd_for(me, workspace)
    sentinel = acc_name("t20").upper()
    model = pick_cheap_model(me, "claude-code")
    sid = me.must("session_create", {"workspace": workspace, "title": acc_name("t20"), "engine": "claude"})["id"]

    def first() -> str:
        b = ClaudeBridge(me.url, me.token)
        try:
            b.hello()
            b.start(session_id=sid, cwd=cwd, model=model, permission_mode="bypassPermissions",
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN})
            b.send_text(f"Remember this reference code for later: {sentinel}. Reply with exactly OK and nothing else.")
            resume_id = _resume_id_after_bind(me, sid, _claude_engine_session_id(b))
            b.drain_turn(timeout=60.0)
            b.close_query()
            return resume_id
        finally:
            b.close()

    resume_id = retry_on_disconnect(first)

    def resumed() -> dict:
        b = ClaudeBridge(me.url, me.token)
        try:
            b.hello()
            b.start(session_id=acc_name("sess"), cwd=cwd, model=model, permission_mode="bypassPermissions",
                    resume_sdk_session_id=resume_id, extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN})
            b.send_text("What was the reference code I told you earlier? Reply with exactly that code and nothing else.")
            turn = b.drain_turn(timeout=60.0)
            b.close_query()
            return turn
        finally:
            b.close()

    turn2 = retry_on_disconnect(resumed)
    assert sentinel in turn2["text"], f"resume 后 agent 记不起哨兵：{turn2['text']!r:.300}"


@pytest.mark.case("T-20")
def test_t20_codex_resume_without_usage_report(me: Node, workspace: str) -> None:
    cwd = _cwd_for(me, workspace)
    sentinel = acc_name("t20").upper()
    model = pick_cheap_model(me, "codex")
    sid = me.must("session_create", {"workspace": workspace, "title": acc_name("t20"), "engine": "codex"})["id"]

    def first() -> str:
        b = CodexBridge(me.url, me.token)
        try:
            b.initialize()
            b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access")
            resume_id = _resume_id_after_bind(me, sid, b.thread_id)
            b.turn_start(
                f"Remember this reference code for later: {sentinel}. Reply with exactly OK and nothing else. "
                "Do not run any commands."
            )
            turn = b.drain_turn(timeout=90.0)
            assert turn["status"] == "completed", f"第一轮未正常结束：{turn['raw_turn']!r:.300}"
            return resume_id
        finally:
            b.close()

    resume_id = retry_on_disconnect(first)

    def resumed() -> dict:
        b = CodexBridge(me.url, me.token)
        try:
            b.initialize()
            b.thread_resume(resume_id, cwd=cwd, approval_policy="never", sandbox="danger-full-access")
            b.turn_start(
                "What was the reference code I told you earlier? Reply with exactly that code and nothing else. "
                "Do not run any commands."
            )
            return b.drain_turn(timeout=90.0)
        finally:
            b.close()

    turn2 = retry_on_disconnect(resumed)
    assert sentinel in turn2["text"], f"resume 后 agent 记不起哨兵：{turn2['text']!r:.300}"


# =============================================================================
# T-04 [周][双] —— 生成中途停止 → 这一轮结束，会话还能继续发。
# =============================================================================


@pytest.mark.case("T-04")
@pytest.mark.weekly
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t04_interrupt_mid_turn_then_session_still_usable(me: Node, workspace: str, engine: str) -> None:
    cwd = _cwd_for(me, workspace)

    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")

        def run() -> None:
            b = ClaudeBridge(me.url, me.token)
            try:
                b.hello()
                b.start(
                    session_id=acc_name("sess"),
                    cwd=cwd,
                    model=model,
                    permission_mode="bypassPermissions",
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                )
                b.send_text("Write a very long, detailed 2000-word essay about the history of tea.")
                # 给 SDK 一点时间真的开始生成，再打断。
                time.sleep(3.0)
                b.interrupt(timeout=30.0)
                turn = b.drain_turn(timeout=30.0)
                assert turn is not None
                # 会话还能继续发一条新消息，且能正常收到回复。
                b.send_text("Reply with exactly PONG and nothing else.")
                turn2 = b.drain_turn(timeout=60.0)
                assert "PONG" in turn2["text"], f"打断后会话发不出新一轮：{turn2['text']!r:.300}"
                b.close_query()
            finally:
                b.close()

        retry_on_disconnect(run)
    else:
        model = pick_cheap_model(me, "codex")

        def run() -> None:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access")
                b.turn_start("Write a very long, detailed 2000-word essay about the history of tea.")
                time.sleep(3.0)
                b.turn_interrupt(timeout=30.0)
                # 中断后仍应该收到 turn/completed（大多以 interrupted/aborted 收口）。
                try:
                    turn = b.drain_turn(timeout=30.0)
                except BridgeTimeout:
                    turn = None
                b.turn_start("Reply with exactly PONG and nothing else.")
                turn2 = b.drain_turn(timeout=60.0)
                assert turn2["status"] == "completed", f"打断后新一轮未正常结束：{turn2['raw_turn']!r:.300}"
                assert "PONG" in turn2["text"], f"打断后会话发不出新一轮：{turn2['text']!r:.300}"
            finally:
                b.close()

        retry_on_disconnect(run)


# =============================================================================
# T-05 [周][双] —— 一轮结束后读逐字稿，与实际对话一致。
# =============================================================================


@pytest.mark.case("T-05")
@pytest.mark.weekly
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t05_transcript_matches_actual_conversation(me: Node, workspace: str, engine: str) -> None:
    cwd = _cwd_for(me, workspace)
    sentinel = acc_name("t05").upper()
    agent_key = "claude-code" if engine == "claude" else "codex"

    before = me.must("transcript_list", {"agent": agent_key})
    before_paths = {f["path"]: f.get("size", 0) for f in before.get("files") or before.get("transcripts") or []}

    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")
        turn = _write_probe_claude(me, cwd, model, sentinel, "acc-t05.txt", timeout=60.0)
        assert sentinel in turn["text"]
    else:
        model = pick_cheap_model(me, "codex")
        turn = _write_probe_codex(me, cwd, model, sentinel, "acc-t05.txt", timeout=60.0)
        assert turn["status"] == "completed"
        assert sentinel in turn["text"]

    after = me.must("transcript_list", {"agent": agent_key})
    after_files = after.get("files") or after.get("transcripts") or []
    # 找一个新出现的、或者变大了的记录文件——就是刚才这一轮写的那份。
    candidates = [
        f for f in after_files
        if f["path"] not in before_paths or f.get("size", 0) > before_paths.get(f["path"], 0)
    ]
    assert candidates, f"没有找到刚才这一轮对应的逐字稿文件；transcript_list 前后：{before_paths!r} -> {after_files!r:.300}"
    candidates.sort(key=lambda f: f.get("size", 0), reverse=True)
    target = candidates[0]

    read = me.must("transcript_read", {"agent": agent_key, "path": target["path"], "offset": 0})
    transcript = read.get("transcript")
    assert transcript is not None, f"transcript_read 返回了 null：{read!r:.300}"
    raw_text = transcript.get("text") or transcript.get("content") or str(transcript)
    assert sentinel in raw_text, f"逐字稿里没有这一轮的哨兵内容：{raw_text[:2000]!r}"


# =============================================================================
# T-06 [周][双] —— 一轮对话后查用量，数值增加，用户侧和管理员侧一致。
# =============================================================================


@pytest.mark.case("T-06")
@pytest.mark.weekly
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t06_usage_increases_and_matches_admin_view(me: Node, cp, workspace: str, engine: str) -> None:
    w = me.must("session_create", {"workspace": workspace, "title": "acc-t06", "engine": engine})
    session_id = w["id"]
    cwd = _cwd_for(me, workspace)

    def total_tokens_of(data: dict) -> int:
        return sum(int(row.get("total_tokens") or 0) for row in data.get("daily") or [])

    before = total_tokens_of(me.must("operator_usage", {"days": 1}))

    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")

        def run() -> dict:
            b = ClaudeBridge(me.url, me.token)
            try:
                b.hello()
                b.start(
                    session_id=session_id,
                    cwd=cwd,
                    model=model,
                    permission_mode="bypassPermissions",
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                )
                b.send_text("Reply with exactly OK and nothing else.")
                turn = b.drain_turn(timeout=60.0)
                b.close_query()
                return turn
            finally:
                b.close()

        turn = retry_on_disconnect(run)
        result = turn["result"] or {}
        usage = result.get("usage") or {}
        me.must(
            "usage_report",
            {
                "session_id": session_id,
                "model": result.get("result_model") or model,
                "total_cost_usd": result.get("total_cost_usd"),
                "usage": usage,
            },
        )
    else:
        model = pick_cheap_model(me, "codex")

        def run() -> dict:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access")
                b.turn_start("Reply with exactly OK and nothing else. Do not run any commands.")
                return b.drain_turn(timeout=90.0)
            finally:
                b.close()

        turn = retry_on_disconnect(run)
        tu = turn.get("token_usage") or {}
        usage = {
            "input_tokens": tu.get("inputTokens"),
            "output_tokens": tu.get("outputTokens"),
            "cache_read_input_tokens": tu.get("cachedInputTokens"),
        }
        assert tu, f"codex 这一轮没有收到 thread/tokenUsage/updated 通知：{turn['notifications']!r:.500}"
        me.must(
            "usage_report",
            {
                "session_id": session_id,
                "model": model,
                "usage": usage,
            },
        )

    after = total_tokens_of(me.must("operator_usage", {"days": 1}))
    assert after > before, f"usage_report 之后 operator_usage 总用量没有增加：{before} -> {after}"

    admin_view = cp.must("admin_operator_node_usage", {"name": "marcus", "days": 1})
    admin_after = total_tokens_of(admin_view)
    assert admin_after == after, (
        f"管理员侧看到的用量({admin_after})与用户侧({after})不一致"
    )


# =============================================================================
# T-07 [双][快] —— 工作目录指向工作区外 → 会话在开始前被拒。
# =============================================================================


@pytest.mark.case("T-07")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t07_cwd_outside_workspace_rejected_before_start(me: Node, engine: str) -> None:
    outside_cwd = "/tmp/acc-outside-" + acc_name("x")

    if engine == "claude":
        b = ClaudeBridge(me.url, me.token)
        try:
            b.hello()
            with pytest.raises(BridgeError) as ei:
                b.start(
                    session_id=acc_name("sess"),
                    cwd=outside_cwd,
                    model="glm-5.3-flash",
                    permission_mode="bypassPermissions",
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                    timeout=20.0,
                )
            assert ei.value.code == "INVALID_PARAMS", f"预期 INVALID_PARAMS，实际 {ei.value.code!r}: {ei.value}"
        finally:
            b.close()
    else:
        b = CodexBridge(me.url, me.token)
        try:
            b.initialize()
            with pytest.raises(BridgeError) as ei:
                b.thread_start(cwd=outside_cwd, model="glm-5.3-flash", approval_policy="never", sandbox="danger-full-access", timeout=20.0)
            data = ei.value.raw.get("data") if isinstance(ei.value.raw, dict) else None
            escape_code = (data or {}).get("code")
            assert escape_code in ("workdir_escape", "workdir_unsupported"), (
                f"预期工作目录越界错误，实际 {ei.value.raw!r:.300}"
            )
        finally:
            b.close()


# =============================================================================
# T-08 [快] —— 取能力时不传引擎 → 报错，不会把 Claude 的模型表给 Codex。
# =============================================================================


@pytest.mark.case("T-08")
def test_t08_agent_capabilities_requires_agent_param(me: Node) -> None:
    resp = me.rpc("agent_capabilities", {})
    assert not resp.ok, f"没传 agent 居然成功了：{resp.body!r:.300}"
    assert resp.status == 400, f"预期 400，实际 {resp.status}"
    assert resp.code in ("bad_params",), f"预期 bad_params，实际 {resp.code!r}: {resp.body!r:.300}"

    # 传一个不认识的 agent 同样要拒，不能悄悄退回 claude 的目录。
    resp2 = me.rpc("agent_capabilities", {"agent": "not-a-real-agent"})
    assert not resp2.ok
    assert resp2.status == 400


# =============================================================================
# T-09 [周][S] —— SSH 项目会话里让 agent 在远端写文件 → 靶机上能看到。
# =============================================================================


SSH_BUNDLE_PATH = "/opt/awb/cc-mgr/beatrice-ssh.cjs"
SSH_HOST_ID = "sshwalk-target"
SSH_REMOTE_DIR = "/home/sshtest"


@pytest.mark.case("T-09")
@pytest.mark.weekly
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t09_ssh_project_agent_writes_remote_file(me: Node, workspace: str, engine: str) -> None:
    from lab import target_sh

    sentinel = acc_name("t09").upper()
    fname = f"acc-t09-{engine}.txt"
    remote_path = f"{SSH_REMOTE_DIR}/{fname}"
    cwd = _cwd_for(me, workspace)  # agent 进程本身仍跑在本地 scratch 工作区
    ssh_session_key = acc_name("sshkey")

    me.must("ssh_target_set", {"session_id": ssh_session_key, "host": SSH_HOST_ID, "cwd": SSH_REMOTE_DIR})
    try:
        prompt = (
            f"You have an MCP tool group named beatrice_ssh with tools like ssh_write / "
            f"ssh_exec that operate on a pre-registered remote host named "
            f"'{SSH_HOST_ID}'. Use the beatrice_ssh ssh_write tool to write the exact "
            f"content {sentinel} into the remote file {remote_path} on host "
            f"'{SSH_HOST_ID}'. Then reply with exactly {sentinel} and nothing else."
        )
        mcp_servers = {
            "beatrice_ssh": {
                "type": "stdio",
                "command": "node",
                "args": [SSH_BUNDLE_PATH, "--session", ssh_session_key],
            }
        }

        if engine == "claude":
            model = pick_cheap_model(me, "claude-code")

            def run() -> dict:
                b = ClaudeBridge(me.url, me.token)
                try:
                    b.hello()
                    b.start(
                        session_id=ssh_session_key,
                        cwd=cwd,
                        model=model,
                        permission_mode="bypassPermissions",
                        mcp_servers=mcp_servers,
                        extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                    )
                    b.send_text(prompt)
                    turn = b.drain_turn(timeout=90.0)
                    b.close_query()
                    return turn
                finally:
                    b.close()

            turn = retry_on_disconnect(run)
            assert sentinel in turn["text"], f"agent 没有复述哨兵：{turn['text']!r:.300}"
        else:
            model = pick_cheap_model(me, "codex")

            def run() -> dict:
                b = CodexBridge(me.url, me.token)
                try:
                    b.initialize()
                    b.thread_start(
                        cwd=cwd,
                        model=model,
                        approval_policy="never",
                        sandbox="danger-full-access",
                        config={
                            "mcp_servers.beatrice_ssh.command": "node",
                            "mcp_servers.beatrice_ssh.args": [SSH_BUNDLE_PATH, "--session", ssh_session_key],
                        },
                    )
                    b.turn_start(prompt)
                    return b.drain_turn(timeout=90.0)
                finally:
                    b.close()

            turn = retry_on_disconnect(run)
            assert turn["status"] == "completed", f"codex 轮未正常结束：{turn['raw_turn']!r:.300}"
            assert sentinel in turn["text"], f"agent 没有复述哨兵：{turn['text']!r:.300}"

        # 独立核对：docker exec 到靶机容器里直接 cat，不信 agent 自述。
        rc, out = target_sh(f"cat {remote_path}")
        assert rc == 0, f"靶机上读不到文件：rc={rc} out={out!r}"
        assert sentinel in out, f"靶机上的文件内容不含哨兵：{out!r}"
    finally:
        me.rpc("ssh_target_set", {"session_id": ssh_session_key, "host": ""})
        target_sh(f"rm -f {remote_path}")
