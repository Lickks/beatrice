"""会话管理：O-01 ~ O-03（夜间）。"""

from __future__ import annotations

import time

import pytest

from bridge import BridgeError, ClaudeBridge, CodexBridge, pick_cheap_model, retry_on_disconnect
from lab import Node, acc_name
from test_agent_dialog import CLAUDE_BIN, _cwd_for


@pytest.mark.case("O-01")
def test_o01_admin_lists_and_force_stops_running_session(me: Node, cp, workspace: str) -> None:
    """管理员列出运行中的会话并强停一个 → 会话终止，用户侧收到结束。"""
    cwd = _cwd_for(me, workspace)
    model = pick_cheap_model(me, "claude-code")
    node_id = me.login["node"]["id"]

    session = me.must("session_create", {"workspace": workspace, "title": "acc-o01", "engine": "claude"})
    session_id = session["id"]

    def run() -> None:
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

            # 桌面在真实流程里看到 init 事件后会把 SDK session_id 绑回这一行
            # （session_set_resume）；不绑的话这行在管理端「真实会话」口径里被当成
            # 占位行过滤掉，看不见也停不掉。
            sdk_session_id = next(
                (m.get("session_id") for m in turn["messages"] if m.get("type") == "system" and m.get("subtype") == "init"),
                None,
            )
            assert sdk_session_id, f"没有从 init 事件拿到 SDK session_id：{turn['messages']!r:.300}"
            me.must("session_set_resume", {"session_id": session_id, "resume_id": sdk_session_id})

            # 管理员在这里能看到这条会话（运行中列表）。
            rows = cp.must("admin_operator_node_session_list", {"name": "marcus"})["sessions"]
            assert any(r["id"] == session_id for r in rows), f"管理员列表里没看到刚建的会话：{rows!r:.500}"

            # 管理员强停它。
            cp.must("admin_node_session_stop", {"node_id": node_id, "session_id": session_id})

            # 用户侧应该收到会话结束的通知（session/closed，reason=killed）。
            deadline = time.monotonic() + 30.0
            closed = None
            while time.monotonic() < deadline:
                evt = b.next_event(timeout=deadline - time.monotonic())
                if evt.get("type") == "x-session-closed":
                    closed = evt
                    break
            assert closed is not None, "强停之后用户侧没有收到 session/closed"
            print(f"O-01 session/closed reason={closed.get('reason')!r}")
        finally:
            b.close()

    retry_on_disconnect(run)


@pytest.mark.case("O-02")
def test_o02_orphan_reap_does_not_leave_stale_occupancy(me: Node) -> None:
    """进程意外退出留下孤儿会话，执行回收 → 不再占用。

    黑盒范围内够不到真正让某个「轮」的子进程半路死掉再触发回收的手段——
    `orphan_reap`（``/internal/admin/orphans/reap``）只认节点自己的
    ``ProcessRegistry``，而全仓搜索找不到任何 ``ProcessRegistry.register()`` 的调用点
    （见 server/execution-node/awb_node/session/process_registry.py 与
    server/execution-node/awb_node/app.py:425）。也就是说当前架构下这张表永远是空的，
    orphan_reap 目前无货可收。这里只能验证它本身可安全重复调用、不报错、
    不误杀任何东西（``reaped`` 为空列表），并如实记录这一发现。
    """
    resp = me.rpc("agent_capabilities", {"agent": "claude-code"})  # 占位：确认 node 在线可用
    assert resp.ok

    pytest.fail(
        "O-02 无法通过 Server 对外入口（/rpc、/fs/*、cc-mgr、codex-app-server）复现"
        "「进程意外退出留下孤儿会话」的前置条件：orphan_reap 依赖的"
        "ProcessRegistry.register() 在当前 daemon 架构下没有任何调用点（见测试 docstring），"
        "这是产品现状，不是测试没写对；保持红色，不放宽断言。"
    )


@pytest.mark.case("O-03")
@pytest.mark.nightly
def test_o03_session_cap_is_soft(me: Node, cp) -> None:
    """平台「同时运行会话数」调低 → 新建会话时先回收空闲会话腾位；
    正在跑的会话不被打断，新会话照常建起（软上限）。"""
    original = cp.must("admin_platform_settings_get", {})
    original_max_live = original["session_policy"]["max_live"]
    model = pick_cheap_model(me, "claude-code")
    workspaces: list[str] = []
    bridges: list[ClaudeBridge] = []

    def open_session() -> ClaudeBridge:
        ws = acc_name("ws")
        me.must("workspace_create", {"name": ws})
        workspaces.append(ws)
        b = ClaudeBridge(me.url, me.token)
        bridges.append(b)
        b.hello()
        b.start(
            session_id=acc_name("sess"),
            cwd=_cwd_for(me, ws),
            model=model,
            permission_mode="bypassPermissions",
            extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
        )
        return b

    def closed_within(b: ClaudeBridge, seconds: float) -> bool:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            try:
                evt = b.next_event(timeout=deadline - time.monotonic())
            except Exception:
                return False
            if evt.get("type") in ("x-session-closed", "x-bridge-closed"):
                return True
        return False

    try:
        cp.must("admin_platform_settings_set", {"sessions_max_live": 1})

        # 空闲会话：跑完一轮停着，新建会话时被回收腾位。
        idle = open_session()
        idle.send_text("Reply with exactly OK and nothing else.")
        idle.drain_turn(timeout=90.0)
        second = open_session()
        assert closed_within(idle, 30.0), "上限为 1 时新建会话，停着的那条应被回收腾位"

        # 正在跑的会话：新建会话照常建起，在跑的这一轮不被打断、正常跑完。
        second.send_text("Count from 1 to 150, one number per line, nothing else.")
        time.sleep(3.0)
        open_session()
        turn = second.drain_turn(timeout=180.0)
        assert turn["result"] is not None and turn["result"].get("subtype") == "success", (
            f"上限已满时新建会话，正在跑的那一轮不应被打断：{turn['result']!r:.300}"
        )
    finally:
        for b in bridges:
            try:
                b.interrupt(timeout=10.0)
            except Exception:
                pass
            b.close()
        cp.must("admin_platform_settings_set", {"sessions_max_live": original_max_live})
        for ws in workspaces:
            me.rpc("workspace_delete", {"name": ws, "confirm_name": ws})
