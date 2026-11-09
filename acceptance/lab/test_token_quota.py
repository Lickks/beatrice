"""个人 5 小时 token 额度：T-10 [双][临时号]。

两个引擎烧同一份每人额度：引擎实际用量超过上限后，Claude 和 Codex
都开不了新一轮，个人额度卡片的接口显示已超额。只走到「开新一轮」的闸门，通过真实调用产生用量。
"""

from __future__ import annotations

import pytest

from bridge import BridgeError, ClaudeBridge, CodexBridge, pick_cheap_model
from lab import Cp, Node, acc_name
from metering import metered_turn

CLAUDE_BIN = "/usr/local/bin/claude"
LIMIT = 1_000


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


@pytest.mark.case("T-10")
def test_t10_personal_token_quota_blocks_both_engines(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    node = acct.login()
    cp.must("admin_operator_node_quota_set", {"user_id": acct.user_id, "token_quota_5h": 1_000_000})

    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    cwd = f"{node.must('whoami')['personal_root']}/workspaces/{ws}"
    claude_model = pick_cheap_model(node, "claude-code")
    codex_model = pick_cheap_model(node, "codex")

    # 额度没用完：两个引擎都能开新会话。
    _claude_start(node, cwd, claude_model)
    _codex_thread_start(node, cwd, codex_model)

    session = node.must("session_create", {"workspace": ws, "title": "acc-t10", "engine": "codex"})
    used = metered_turn(node, "codex", session["id"], cwd)
    limit = min(LIMIT, used - 1)
    cp.must("admin_operator_node_quota_set", {"user_id": acct.user_id, "token_quota_5h": limit})

    with pytest.raises(BridgeError) as claude_err:
        _claude_start(node, cwd, claude_model)
    assert claude_err.value.code == "QUOTA_EXCEEDED", f"Claude 超额后应被额度闸拦下：{claude_err.value.raw!r:.300}"
    assert "额度" in str(claude_err.value), f"拒发提示应说明额度用完：{claude_err.value}"

    with pytest.raises(BridgeError) as codex_err:
        _codex_thread_start(node, cwd, codex_model)
    raw = codex_err.value.raw if isinstance(codex_err.value.raw, dict) else {}
    assert (raw.get("data") or {}).get("code") == "codex_quota_exceeded", f"Codex 超额后应被额度闸拦下：{raw!r:.300}"
    assert str(raw.get("message") or "").startswith("[QUOTA_EXCEEDED] "), f"桌面靠这个前缀识别额度拒发：{raw!r:.300}"

    for method in ("claude_subscription_usage", "codex_subscription_usage"):
        my = node.must(method).get("myQuota") or {}
        assert my.get("limit") == limit and int(my.get("used") or 0) >= used, f"{method} 的个人额度不对：{my!r}"


@pytest.mark.case("T-24")
def test_t24_admin_resets_current_usage_keeps_window(cp: Cp, tmp_account) -> None:
    from metering import _session_tokens

    acct = tmp_account()
    node = acct.login()
    cp.must("admin_operator_node_quota_set", {"user_id": acct.user_id, "token_quota_5h": 1_000_000})
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    cwd = f"{node.must('whoami')['personal_root']}/workspaces/{ws}"
    claude_model = pick_cheap_model(node, "claude-code")

    session = node.must("session_create", {"workspace": ws, "title": "acc-t24", "engine": "codex"})
    used = metered_turn(node, "codex", session["id"], cwd)
    limit = min(LIMIT, used - 1)
    cp.must("admin_operator_node_quota_set", {"user_id": acct.user_id, "token_quota_5h": limit})
    with pytest.raises(BridgeError):
        _claude_start(node, cwd, claude_model)
    before = node.must("claude_subscription_usage").get("myQuota") or {}
    assert before.get("resetsAt"), f"超额时应有窗口和重置时间：{before!r}"
    stats_before = _session_tokens(node, session["id"])

    result = cp.must("admin_token_quota_reset", {"user_ids": [acct.user_id]})["results"]
    assert [r["ok"] for r in result] == [True], f"重置应成功：{result!r}"

    after = node.must("claude_subscription_usage").get("myQuota") or {}
    assert int(after.get("used") or 0) == 0, f"重置后本档已用量应清零：{after!r}"
    assert (after.get("windowStart"), after.get("resetsAt")) == (before.get("windowStart"), before.get("resetsAt")), \
        f"重置不该动窗口和重置时间：前 {before!r} 后 {after!r}"
    _claude_start(node, cwd, claude_model)  # 不再被额度闸拦
    assert _session_tokens(node, session["id"]) == stats_before, "重置不该影响用量统计"

    mine = [r for r in cp.must("admin_token_quota_resets")["resets"] if r["user_id"] == acct.user_id]
    assert len(mine) == 1, f"应留下一条重置记录：{mine!r}"
    own = cp.must("admin_token_quota_resets", {"user_id": acct.user_id})["resets"]
    assert [r["id"] for r in own] == [mine[0]["id"]], f"按账号查重置记录（账号页用）应只有这一条：{own!r}"
    assert mine[0]["used_before"] >= used and mine[0]["limit"] == limit, f"重置记录内容不对：{mine[0]!r}"
    assert mine[0]["resets_at"] == before.get("resetsAt"), f"记录里的窗口应是被重置的那一档：{mine[0]!r}"
