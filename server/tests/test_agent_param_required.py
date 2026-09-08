#!/usr/bin/env python3
"""带引擎维度的 RPC 必须要求调用方点名引擎，不给默认值。

这三个 RPC 的服务端实现都曾经写死 Claude（或缺省成 Claude）：``skill_list`` 只扫
``.claude``、``transcript_*`` 只读 ``claude-home``、``agent_capabilities`` 缺省
``claude-code``。它们的共同失败方式不是报错，而是**返回一份看起来正常但属于另一个
引擎的结果**：codex 会话看到跑不了的 Claude 命令、技能用量恒为 0、模型表里全是
codex 那边不存在的模型。所以缺省值本身就是 bug，这组用例把它钉死。
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.store.types import AuthContext, Operator  # noqa: E402
from awb_node.rpc import AGENT_KINDS, RpcError, RpcRouter  # noqa: E402


def _ctx(root: Path) -> AuthContext:
    operator = Operator(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root=str(root),
        created_at="2026-01-01T00:00:00+08:00",
        active=True,
        home_dir=str(root / "home"),
    )
    return AuthContext(kind="operator", operator=operator)


@pytest.fixture()
def router() -> RpcRouter:
    return RpcRouter.__new__(RpcRouter)


@pytest.mark.parametrize("method", ["skill_list", "transcript_list", "agent_capabilities"])
@pytest.mark.parametrize("params", [{}, {"agent": ""}, {"agent": "claude"}, {"agent": "pi"}])
def test_missing_or_unknown_agent_is_rejected(
    router: RpcRouter, method: str, params: dict, tmp_path: Path
) -> None:
    (tmp_path / "home").mkdir()
    with pytest.raises(RpcError):
        getattr(router, method)(_ctx(tmp_path), dict(params))


def test_transcript_read_rejects_missing_agent(router: RpcRouter, tmp_path: Path) -> None:
    (tmp_path / "home").mkdir()
    with pytest.raises(RpcError):
        router.transcript_read(_ctx(tmp_path), {"path": "/x/y.jsonl"})


@pytest.mark.parametrize("agent", AGENT_KINDS)
def test_skill_list_and_transcript_list_accept_both_agents(
    router: RpcRouter, agent: str, tmp_path: Path
) -> None:
    """两个引擎都能查，而且各查各的目录（空目录返回空结果，不是报错）。"""
    (tmp_path / "home").mkdir()
    assert router.skill_list(_ctx(tmp_path), {"agent": agent})["skills"] == []
    assert router.transcript_list(_ctx(tmp_path), {"agent": agent})["files"] == []
