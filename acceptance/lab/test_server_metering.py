"""Server 自己记账：T-14 ~ T-17。

站在桌面的位置：会话先用 ``usage_bind`` 登记引擎会话号（Claude CLI session uuid /
Codex threadId），用量由 Server 从引擎自己的调用记录
入账。节点每 10 秒扫一次，Claude daemon 每 20 秒或每轮结束落一次账，所以查用量都
轮询等一会儿。
"""

from __future__ import annotations

import time

import pytest

from bridge import retry_on_disconnect
from lab import Node, acc_name
from test_agent_dialog import _cwd_for

from metering import METER_WAIT, _session_tokens, _wait_tokens, _new_session, _start, _start_claude, metered_turn


# =============================================================================
# T-14 [快][双] —— 开一轮就断开、全程不上报，Server 照样把这一轮记上。
# =============================================================================


@pytest.mark.case("T-14")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t14_turn_finished_after_disconnect_is_metered(me: Node, workspace: str, engine: str) -> None:
    sid = _new_session(me, workspace, engine, "acc-t14")
    cwd = _cwd_for(me, workspace)

    def run() -> None:
        b, _ = _start(me, engine, sid, cwd, "Reply with exactly OK and nothing else. Do not run any commands.")
        b.close()  # 不等这一轮结束

    retry_on_disconnect(run)
    got = _wait_tokens(me, sid)
    assert got > 0, f"{engine} 断开后跑完的这一轮在 {METER_WAIT}s 内没有记到会话 {sid} 上"


# =============================================================================
# T-15 [周][双] —— 一轮还没结束，前面几次调用的用量已经入账。
# =============================================================================


@pytest.mark.case("T-15")
@pytest.mark.weekly
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t15_long_turn_is_metered_before_it_ends(me: Node, workspace: str, engine: str) -> None:
    sid = _new_session(me, workspace, engine, "acc-t15")
    cwd = _cwd_for(me, workspace)
    prompt = (
        "Run the shell command `sleep 40`. After it finishes, run `sleep 40` again as a separate command. "
        "Then reply with exactly DONE."
    )
    b, _ = _start(me, engine, sid, cwd, prompt)
    try:
        started = time.monotonic()
        got = _wait_tokens(me, sid, timeout=70.0)
        metered_at = time.monotonic() - started
        assert got > 0, f"{engine} 这一轮开始 {metered_at:.0f}s 后会话 {sid} 还没有任何用量"
        # 两条 sleep 40 跑完这一轮至少 80 秒：比记上用量的时刻晚，说明记账发生在轮内。
        b.drain_turn(timeout=180.0)
        took = time.monotonic() - started
        assert took >= 80.0, f"{engine} 这一轮只跑了 {took:.0f}s，agent 没照做两条 sleep，这次不能说明轮内入账"
    finally:
        b.close()


# =============================================================================
# T-16 [快][双] —— 节点拒绝客户端提供的 token，绑定与否都不能写账。
# =============================================================================


@pytest.mark.case("T-16")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t16_client_token_report_is_unavailable(me: Node, workspace: str, engine: str) -> None:
    for bound in (False, True):
        sid = _new_session(me, workspace, engine, "acc-t16")
        if bound:
            me.must("usage_bind", {"session_id": sid, "engine_session_id": "11111111-2222-3333-4444-555555555555"})
        out = me.rpc("usage_report", {"session_id": sid, "usage": {"input_tokens": 1010}})
        assert not out.ok and out.code == "unknown_method", out.body
        assert _session_tokens(me, sid) == 0


@pytest.mark.case("T-23")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t23_collaboration_sessions_are_counted_once(tmp_account, engine: str) -> None:
    from concurrent.futures import ThreadPoolExecutor

    node = tmp_account().login()
    workspace = acc_name("t23")
    node.must("workspace_create", {"name": workspace})
    cwd = _cwd_for(node, workspace)
    sessions = [_new_session(node, workspace, engine, f"acc-t23-{role}") for role in ("lead", "worker-1", "worker-2")]
    with ThreadPoolExecutor(max_workers=3) as pool:
        futures = [pool.submit(metered_turn, node, engine, sid, cwd) for sid in sessions]
        for future in futures:
            assert future.result() > 0

    time.sleep(45)
    expected = {sid: _session_tokens(node, sid) for sid in sessions}
    data = node.must("operator_usage", {"days": 1, "slim": True})
    total = sum(int(row.get("total_tokens") or 0) for row in data.get("daily") or [])
    assert total == sum(expected.values()), f"账号总量必须包含 Lead 与两个 Worker 且只加一次：{data!r}"
    time.sleep(15)
    assert {sid: _session_tokens(node, sid) for sid in sessions} == expected, "节点重扫不能重复入账"


# =============================================================================
# T-17 [周] —— 手动压缩那次调用的用量也记上（只验 Claude，见清单）。
# =============================================================================


@pytest.mark.case("T-17")
@pytest.mark.weekly
def test_t17_manual_compact_usage_is_metered(me: Node, workspace: str) -> None:
    sid = _new_session(me, workspace, "claude", "acc-t17")
    cwd = _cwd_for(me, workspace)
    b, _ = _start_claude(me, sid, cwd, f"Remember the code word {acc_name('w')}. Reply with exactly OK.")
    try:
        b.drain_turn(timeout=120.0)
        before = _wait_tokens(me, sid)
        assert before > 0, "第一轮没有被 Server 记上"
        time.sleep(45)
        before = _session_tokens(me, sid)
        b.send_text("/compact")
        assert b.drain_turn(timeout=240.0).get("result") is not None, "/compact 没有正常结束"
    finally:
        b.close()
    after = _wait_tokens(me, sid, above=before)
    assert after > before, f"/compact 之后会话用量没有增加：{before} -> {after}"


# =============================================================================
# T-21 [快][双] —— 会话行停在旧引擎时，按实际引擎跑一轮照样记得上账。
# =============================================================================


@pytest.mark.case("T-21")
@pytest.mark.parametrize(
    ("row_engine", "run_engine"),
    [("codex", "claude"), ("claude", "codex")],
)
def test_t21_switch_engine_still_meters(me: Node, workspace: str, row_engine: str, run_engine: str) -> None:
    """会话行按一个引擎建、实际按另一个引擎跑，用量不能整段丢。

    线上触发路径：记忆把默认引擎选成这台节点没有可用模型的那个，会话行先按它建好
    （engine 在建行那一刻就定死），codex 起不来的报错让用户切到有模型的引擎再发消息。
    此时 ``usage_bind`` 按会话行派生 engine，把新引擎的会话号绑成旧引擎名下；节点
    按 (engine, 会话号) 精确匹配永远查不到，用量和额度完全不动。
    """
    sid = _new_session(me, workspace, row_engine, f"acc-t21-{row_engine}")
    cwd = _cwd_for(me, workspace)
    agents = {"claude": "claude-code", "codex": "codex"}

    def run() -> None:
        b, esid = _start(me, run_engine, sid, cwd, "Reply with exactly OK and nothing else. Do not run any commands.")
        try:
            # 桌面拿到引擎会话号时会把实际在跑的引擎一并报上来，会话行据此校正。
            me.must("usage_bind", {"session_id": sid, "engine_session_id": esid, "agent": agents[run_engine]})
            b.drain_turn(timeout=120.0)
        finally:
            b.close()

    retry_on_disconnect(run)

    sess = me.must("session_get", {"session_id": sid})
    assert sess["engine"] == run_engine, f"会话行引擎没有跟着校正：{sess['engine']!r}"
    # 上一引擎留在这列的原生标识必须清掉，否则会被当成本引擎的 resume id 交出去。
    assert not sess.get("resume_id"), f"换引擎后 resume_id 应被清空：{sess.get('resume_id')!r}"

    tokens = _wait_tokens(me, sid)
    assert tokens > 0, f"{row_engine} 行跑 {run_engine} 的这一轮没有被记上用量"

