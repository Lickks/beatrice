#!/usr/bin/env python3
"""awbctl 应急 CLI 的引擎子命令。

两个引擎都托管在执行节点上，排查却只有 `claude status` 一条路的话，codex 起不来时
只能靠翻容器日志猜。这组用例盯的是「两个引擎各有一条平行的 status 子命令，且打到
各自的 node-ops 端点」。
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

_CLI = Path(__file__).resolve().parents[1] / "execution-node" / "cli" / "awbctl.py"
_spec = importlib.util.spec_from_file_location("awbctl_under_test", _CLI)
assert _spec is not None and _spec.loader is not None
awbctl = importlib.util.module_from_spec(_spec)
sys.modules["awbctl_under_test"] = awbctl
_spec.loader.exec_module(awbctl)


@pytest.mark.parametrize(
    ("argv", "expected_path"),
    [
        (["claude", "status"], "claude/status"),
        (["codex", "status"], "codex/status"),
    ],
)
def test_engine_status_subcommands_hit_their_own_endpoint(
    argv: list[str], expected_path: str, monkeypatch
) -> None:
    seen: list[tuple[str, str]] = []
    monkeypatch.setattr(
        awbctl,
        "_node_ops_request",
        lambda args, method, path, body=None: (seen.append((method, path)) or (0, {})),
    )

    args = awbctl.build_parser().parse_args(argv)
    assert args.node_ops_command is True
    assert args.func(args) == 0
    assert seen == [("GET", expected_path)]


def test_engine_status_requires_a_subcommand() -> None:
    for engine in ("claude", "codex"):
        with pytest.raises(SystemExit):
            awbctl.build_parser().parse_args([engine])
