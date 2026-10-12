"""账号跨节点迁移的数据完整性：C-17 ~ C-19（C-12 基本迁移在 test_admin.py）。

只经 CP 的管理端 `/rpc` 与节点的对外 `/rpc` 驱动，不 import 产品代码。
"""

from __future__ import annotations

import time
from typing import Iterator

import pytest

from lab import Cp, Node, acc_name

_TARGET = "node_b"


def _start(cp: Cp, username: str) -> str:
    plan = cp.must("admin_operator_migration_plan", {"name": username, "home_node_id": _TARGET})
    if plan.get("blockers"):
        pytest.skip(f"迁移前置条件不满足，环境限制：{plan['blockers']}")
    return cp.must("admin_operator_migrate", {"name": username, "home_node_id": _TARGET})["migration"]["id"]


def _wait(cp: Cp, migration_id: str, timeout: float = 300) -> dict:
    deadline = time.time() + timeout
    while True:
        migration = cp.must("admin_operator_migration_status", {"migration_id": migration_id})["migration"]
        if migration["state"] in {"succeeded", "failed"} or time.time() > deadline:
            return migration
        time.sleep(2)


@pytest.fixture
def migrated_cleanup(cp: Cp) -> Iterator[list[tuple[str, str]]]:
    """迁移成功的账号收尾时清掉源节点上保留的那份数据。"""
    done: list[tuple[str, str]] = []
    yield done
    for username, migration_id in done:
        cp.must("admin_operator_migrate_cleanup_source", {"name": username, "migration_id": migration_id})


def _migrate(cp: Cp, username: str, cleanup: list[tuple[str, str]]) -> None:
    migration_id = _start(cp, username)
    migration = _wait(cp, migration_id)
    assert migration["state"] == "succeeded", migration
    cleanup.append((username, migration_id))


@pytest.mark.case("C-17")
@pytest.mark.weekly
def test_migration_keeps_symlinks_exec_bits_and_clean_git(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    setup = (
        "mkdir -p .venv/bin && ln -s /usr/bin/python3 .venv/bin/python && "
        "printf '#!/bin/sh\\necho acc-exec-ok\\n' > run.sh && chmod 755 run.sh && "
        "git init -q -b main && git config user.email acc@example.com && git config user.name acc && "
        "git add -A && git commit -q -m init && git status --porcelain"
    )
    r = node.must("workspace_exec", {"workspace": ws, "cmd": setup})
    assert r["exitCode"] == 0 and r["stdout"].strip() == "", r

    _migrate(cp, acct.username, migrated_cleanup)

    moved = acct.login()
    assert moved.login["node"]["id"] == _TARGET
    check = "readlink .venv/bin/python && ./run.sh && git status --porcelain"
    r = moved.must("workspace_exec", {"workspace": ws, "cmd": check})
    assert r["exitCode"] == 0, r
    assert r["stdout"].splitlines() == ["/usr/bin/python3", "acc-exec-ok"], r


@pytest.mark.case("C-18")
@pytest.mark.weekly
def test_migration_keeps_codex_smart_subagent_switch(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node = acct.login()
    node.must("subagent_settings_set", {"codexSmartSubagentRouting": True})
    assert node.must("subagent_settings_get")["codexSmartSubagentRouting"] is True

    _migrate(cp, acct.username, migrated_cleanup)

    moved = acct.login()
    assert moved.login["node"]["id"] == _TARGET
    assert moved.must("subagent_settings_get")["codexSmartSubagentRouting"] is True


@pytest.mark.case("C-19")
@pytest.mark.weekly
def test_writes_during_migration_are_rejected_or_kept(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node: Node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    # 撑大一点数据量，让迁移窗口长到够写几次
    r = node.must("workspace_exec", {"workspace": ws, "cmd": "head -c 20000000 /dev/urandom > acc-bulk.bin"})
    assert r["exitCode"] == 0, r

    migration_id = _start(cp, acct.username)
    accepted: list[str] = []
    attempts = 0
    while True:
        state = cp.must("admin_operator_migration_status", {"migration_id": migration_id})["migration"]["state"]
        if state != "running":
            break
        attempts += 1
        name = f"acc-during-{attempts}.txt"
        if node.rpc("fs_write", {"workspace": ws, "path": name, "content": name}, timeout=10).ok:
            accepted.append(name)
        time.sleep(0.2)
    migration = _wait(cp, migration_id)
    assert migration["state"] == "succeeded", migration
    migrated_cleanup.append((acct.username, migration_id))
    assert attempts > 0, "迁移太快，一次写入都没赶上，用例没起作用"

    moved = acct.login()
    assert moved.login["node"]["id"] == _TARGET
    for name in accepted:
        content = moved.must("fs_read", {"workspace": ws, "path": name})
        assert name in (content.get("content") or content.get("text") or str(content)), f"迁移中被接受的写入丢了：{name}"
