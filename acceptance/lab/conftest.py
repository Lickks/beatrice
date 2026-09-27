from __future__ import annotations

import sys
from pathlib import Path
from typing import Callable, Iterator

import pytest

sys.path.insert(0, str(Path(__file__).parent))

from lab import Cp, Node, TmpAccount, acc_name  # noqa: E402


def pytest_configure(config: pytest.Config) -> None:
    config.addinivalue_line("markers", "case(id): 对应 acceptance/用例清单.md 里的编号")
    config.addinivalue_line("markers", "nightly: 只在夜间全量和发版前跑")


@pytest.fixture(scope="session")
def cp() -> Cp:
    return Cp()


@pytest.fixture(scope="session")
def me(cp: Cp) -> Node:
    """公用测试账号 marcus 在自己归属节点上的会话。"""
    return cp.login()


@pytest.fixture
def tmp_account(cp: Cp) -> Iterator[Callable[..., TmpAccount]]:
    made: list[TmpAccount] = []

    def make(node_id: str = "node_a") -> TmpAccount:
        acct = TmpAccount(cp, node_id)
        made.append(acct)
        return acct

    yield make
    for acct in made:
        acct.delete()


@pytest.fixture
def workspace(me: Node) -> Iterator[str]:
    """marcus 名下的临时 AWB 工作区，返回工作区名。"""
    name = acc_name("ws")
    me.must("workspace_create", {"name": name})
    yield name
    me.rpc("workspace_delete", {"name": name, "confirm_name": name})
