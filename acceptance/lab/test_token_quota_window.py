"""个人 5 小时额度按「活动固定窗口」算：T-22 [双][临时号]。

拿不到订阅重置点时，窗口在用户真正发消息那一刻开：起点 = 这次发送时刻，结束点 =
起点 + 5 小时；不用就不开窗、也没有重置时间，闲置多久都不往前推。这里验证读接口
不建窗、两个引擎共用同一档、窗口内起点不漂、用量跟着涨。

跨过 5 小时的闲置在 lab 里等不来（要真等五小时），由 ``test_token_quota.py`` 的
``test_idle_past_expiry_does_not_advance_the_window`` 等单测覆盖。
"""

from __future__ import annotations

from datetime import datetime

import pytest

from bridge import ClaudeBridge, CodexBridge, pick_cheap_model
from lab import Cp, Node, acc_name
from metering import metered_turn

CLAUDE_BIN = "/usr/local/bin/claude"
LIMIT = 1_000_000
WINDOW_SEC = 5 * 3600


def _claude_start(node: Node, cwd: str, model: str) -> None:
    b = ClaudeBridge(node.url, node.token)
    try:
        b.hello()
        b.start(
            session_id=acc_name("sess"),
            cwd=cwd,
            model=model,
            permission_mode="bypassPermissions",
            extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
            timeout=60.0,
        )
        b.close_query()
    finally:
        b.close()


def _codex_thread_start(node: Node, cwd: str, model: str) -> None:
    b = CodexBridge(node.url, node.token)
    try:
        b.initialize()
        b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access", timeout=60.0)
    finally:
        b.close()


def _window(node: Node) -> tuple[int | None, int | None, int]:
    status = node.must("quota_status")
    start = status.get("windowStart")
    if isinstance(start, str):
        start = int(datetime.fromisoformat(start).timestamp())
    return start, status.get("resetsAt"), int(status.get("used") or 0)


@pytest.mark.case("T-22")
def test_t22_personal_quota_uses_activity_fixed_window(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    node = acct.login()
    cp.must("admin_operator_node_quota_set", {"user_id": acct.user_id, "token_quota_5h": LIMIT})

    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    cwd = f"{node.must('whoami')['personal_root']}/workspaces/{ws}"
    claude_model = pick_cheap_model(node, "claude-code")
    codex_model = pick_cheap_model(node, "codex")

    # 还没用过：读额度不建窗，反复读也不长出窗口和重置时间。
    for _ in range(3):
        start, resets_at, used = _window(node)
        assert start is None and resets_at is None, f"没用过就不该有窗口：{start!r} / {resets_at!r}"
        assert used == 0

    # Claude 侧开一次新一轮：这是首次使用，窗口以这一刻开。
    _claude_start(node, cwd, claude_model)
    start1, resets1, _ = _window(node)
    assert start1 is not None and resets1 is not None, f"首次使用后应有窗口和重置时间：{start1!r} / {resets1!r}"
    assert resets1 - start1 == WINDOW_SEC, f"窗口应恰为 5 小时：start={start1} resets={resets1}"

    # Codex 侧开一次新一轮：同一个人同一档，起点和重置时间都不变。
    _codex_thread_start(node, cwd, codex_model)
    start2, resets2, _ = _window(node)
    assert (start2, resets2) == (start1, resets1), f"两个引擎应共用同一档：{(start2, resets2)!r} != {(start1, resets1)!r}"

    # 窗口内再发送：起点和重置时间还是不漂。
    _claude_start(node, cwd, claude_model)
    assert _window(node)[:2] == (start1, resets1)

    # 真实引擎调用入账：已用量跟着涨，窗口不变。
    session = node.must("session_create", {"workspace": ws, "title": "acc-t22", "engine": "codex"})
    metered = metered_turn(node, "codex", session["id"], cwd)
    start3, resets3, used3 = _window(node)
    assert (start3, resets3) == (start1, resets1), "记账不该改窗口"
    assert used3 >= metered, f"窗口内用量应记进这一档：used={used3}"
