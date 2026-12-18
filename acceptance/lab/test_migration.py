"""账号跨节点迁移的数据完整性：C-17 ~ C-19（C-12 基本迁移在 test_admin.py）。

只经 CP 的管理端 `/rpc` 与节点的对外 `/rpc` 驱动，不 import 产品代码。
"""

from __future__ import annotations

import time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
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
        if migration["state"] in {"succeeded", "failed", "cancelled"} or time.time() > deadline:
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


# C-21 / C-22：大账号的增量同步与进度、预拷贝阶段取消。


@pytest.mark.case("C-21")
@pytest.mark.weekly
def test_large_account_migrates_with_visible_progress(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    # 512 MB 随机内容（压不小）+ 一堆小文件，迁完逐个对哈希
    setup = (
        "head -c 536870912 /dev/urandom > acc-big.bin && mkdir -p many && "
        "for i in $(seq 1 2000); do echo acc-$i > many/f$i.txt; done && "
        "sha256sum acc-big.bin many/f1.txt many/f2000.txt"
    )
    before = node.must("workspace_exec", {"workspace": ws, "cmd": setup}, timeout=300)
    assert before["exitCode"] == 0, before

    migration_id = _start(cp, acct.username)
    samples: list[dict] = []
    while True:
        migration = cp.must("admin_operator_migration_status", {"migration_id": migration_id})["migration"]
        if migration["state"] != "running":
            break
        if migration["phase"] == "precopy" and migration.get("bytes_total"):
            samples.append(migration)
        time.sleep(0.2)
    assert migration["state"] == "succeeded", migration
    migrated_cleanup.append((acct.username, migration_id))

    assert samples, "预拷贝期间一次进度都没看到"
    total = samples[-1]["bytes_total"]
    assert total >= 536870912, samples[-1]
    done = [s["bytes_done"] for s in samples if s["bytes_total"] == total]
    assert done == sorted(done) and all(0 <= d <= total for d in done), done
    assert samples[-1]["files_total"] >= 2001

    moved = acct.login()
    assert moved.login["node"]["id"] == _TARGET
    after = moved.must("workspace_exec", {"workspace": ws, "cmd": "sha256sum acc-big.bin many/f1.txt many/f2000.txt && ls many | wc -l"})
    assert after["exitCode"] == 0, after
    assert after["stdout"].splitlines()[:3] == before["stdout"].splitlines(), after
    assert after["stdout"].splitlines()[3].strip() == "2000"


@pytest.mark.case("C-22")
@pytest.mark.weekly
def test_cancel_during_precopy_leaves_account_untouched(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    r = node.must("workspace_exec", {"workspace": ws, "cmd": "head -c 536870912 /dev/urandom > acc-big.bin"}, timeout=300)
    assert r["exitCode"] == 0, r

    migration_id = _start(cp, acct.username)
    cancelled = False
    while not cancelled:
        migration = cp.must("admin_operator_migration_status", {"migration_id": migration_id})["migration"]
        assert migration["state"] == "running", f"还没来得及取消就结束了：{migration}"
        if migration["phase"] == "precopy":
            cp.must("admin_operator_migrate_cancel", {"migration_id": migration_id})
            cancelled = True
        time.sleep(0.05)
    migration = _wait(cp, migration_id)
    assert migration["state"] == "cancelled", migration

    # 账号还在原节点，取消前后都能读写
    same = acct.login()
    assert same.login["node"]["id"] == "node_a"
    same.must("fs_write", {"workspace": ws, "path": "acc-after-cancel.txt", "content": "acc-still-here"})
    r = same.must("workspace_exec", {"workspace": ws, "cmd": "ls -l acc-big.bin | cut -d' ' -f5 && cat acc-after-cancel.txt"})
    assert r["stdout"].split() == ["536870912", "acc-still-here"], r

    # 取消干净：再迁一次照常成功
    _migrate(cp, acct.username, migrated_cleanup)
    assert acct.login().login["node"]["id"] == _TARGET


def _node_tokens(cp: Cp, username: str) -> dict[str, int]:
    """管理端用量总览里，这个账号在各节点上各有多少 token。"""
    usage = cp.must("admin_usage_overview", {"days": 2})
    found: dict[str, int] = {}
    for node in usage.get("per_node") or []:
        for row in node.get("per_operator") or []:
            if row.get("operator") == username:
                found[str(node["node_id"])] = int(row["total_tokens"])
    return found


@pytest.mark.case("C-25")
@pytest.mark.weekly
def test_migration_keeps_usage_history_on_the_source_node(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    sess = node.must("session_create", {"workspace": ws, "title": acc_name("c25"), "engine": "claude"})
    from metering import metered_turn

    cwd = f"{node.must('whoami')['personal_root']}/workspaces/{ws}"
    original = metered_turn(node, "claude", sess["id"], cwd)
    assert _node_tokens(cp, acct.username) == {"node_a": original}

    migration_id = _start(cp, acct.username)
    migration = _wait(cp, migration_id)
    assert migration["state"] == "succeeded", migration
    migrated_cleanup.append((acct.username, migration_id))

    # 迁移完成后重新登录，后续真实调用只计入新节点。
    moved = acct.login()
    cwd = f"{moved.must('whoami')['personal_root']}/workspaces/{ws}"
    new_usage = metered_turn(moved, "claude", sess["id"], cwd)
    expected = {"node_a": original, "node_b": new_usage}
    assert _node_tokens(cp, acct.username) == expected, "迁移前的用量留在旧节点，迁移后的记在新节点，不能翻倍"

    from lab import CP_URL, http

    def personal_history() -> dict:
        response = http("POST", f"{CP_URL}/me/usage-history", token=moved.token,
                        json_body={"days": 280}, timeout=120)
        assert response.ok, response.body
        result = response.result
        assert result["errors"] == [], result
        assert sum(row["total_tokens"] for row in result["daily_by_engine_model"]) == original + new_usage
        assert set(result) == {"days", "daily_by_engine_model", "errors"}

        now = datetime.now(ZoneInfo("Asia/Shanghai")).date()
        window = {"start_date": (now - timedelta(days=29)).isoformat(), "end_date": now.isoformat()}
        ranking = http("POST", f"{CP_URL}/me/usage-task-ranking", token=moved.token,
                       json_body=window, timeout=120)
        assert ranking.ok, ranking.body
        assert ranking.result["errors"] == [], ranking.result
        tasks = [task for task in ranking.result["tasks"] if task["session_id"] == sess["id"]]
        assert len(tasks) == 1 and tasks[0]["total_tokens"] == original + new_usage
        task_total = http("POST", f"{CP_URL}/me/usage-task-totals", token=moved.token,
                          json_body={**window, "session_ids": [sess["id"]]}, timeout=30)
        assert task_total.ok, task_total.body
        assert task_total.result == {"totals": {sess["id"]: original + new_usage}, "errors": []}
        return {"overview": result, "ranking": ranking.result}

    before_cleanup = personal_history()
    cp.must("admin_operator_migrate_cleanup_source", {"name": acct.username, "migration_id": migration_id})
    assert _node_tokens(cp, acct.username) == expected, "清理源节点数据不能带走旧节点的历史用量"
    assert personal_history() == before_cleanup, "清理源账号后个人历史仍完整"


@pytest.mark.case("C-28")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_employee_migration_keeps_worksite_and_native_chat_after_source_cleanup(cp: Cp, tmp_account, engine: str) -> None:
    import shlex

    from lab import HAND_IN, fake
    from test_isolation import _open_term, _run_shell
    from test_team_chat import new_chat
    from test_team_employee_workspace import open_workspace, ticket
    from test_team_employees import on_node
    from test_team_native_completion import chat_file, chat_file_access, command, scripted_turn
    from test_team_native_conversation import anchor_from, eventually, replay, tool_outputs
    from test_team_tools import must, new_issue, team, team_space, wait_run

    owner = tmp_account("node_a").login()
    with team_space(cp, owner, engine, fake=True) as (space_id, employee):
        cid = new_chat(owner, space_id, employee)["id"]
        scripted_turn(owner, cid, {"text": "acc-migration-ready"})
        path = f"/chats/{cid}"
        preview = chat_file_access(owner, cid, "before.txt")
        assert preview["node"]["id"] == "node_a"

        terminal, _ = _open_term(ticket(open_workspace(owner, employee)), "default")
        try:
            setup = (
                "printf '#!/bin/sh\\necho employee-migration-tool\\n' > \"$HOME/bin/acc-migration-tool\""
                ' && chmod 750 "$HOME/bin/acc-migration-tool"'
                ' && acc-migration-tool'
            )
            assert "employee-migration-tool" in _run_shell(terminal, setup, wait_s=3).splitlines()
        finally:
            terminal.close()

        first = scripted_turn(owner, cid, {
            "bash": "acc-migration-tool > " + shlex.quote(preview["path"])},
            {"text": "acc-migration-before"})
        assert chat_file(owner, cid, "before.txt") == b"employee-migration-tool\n"
        before, _ = replay(owner, cid)
        anchor = anchor_from([row for row in before if row["run_id"] == first], engine, "assistant")
        eventually(lambda: must(team("GET", f"/runs/{first}", owner), "读迁移前运行"),
                   lambda run: run["status"] == "completed", "等待迁移前运行退出")

        migration_id = _start(cp, employee["username"])
        migration = _wait(cp, migration_id)
        assert migration["state"] == "succeeded" and migration["phase"] == "done", migration
        cp.must("admin_operator_migrate_cleanup_source", {"migration_id": migration_id})
        root = shlex.quote(f"/data/operators/{employee['username']}")
        assert on_node("node_a", f"test ! -e {root} && echo cleaned") == "cleaned"
        target_ownership = on_node(_TARGET, f"stat -c '%u:%g %a' {root}/team-home/bin/acc-migration-tool")
        target_identity = on_node(_TARGET, f"stat -c '%u:%g' {root}/workspaces")
        assert target_identity != "0:0" and target_ownership == f"{target_identity} 750"

        access = open_workspace(owner, employee)
        assert access["node"]["id"] == _TARGET
        terminal, _ = _open_term(ticket(access), "default")
        try:
            # 命令回显只有命令名，输出中才有工具内容。
            assert "employee-migration-tool" in _run_shell(terminal, "acc-migration-tool", wait_s=3).splitlines()
        finally:
            terminal.close()
        assert chat_file_access(owner, cid, "before.txt")["node"]["id"] == _TARGET
        assert chat_file(owner, cid, "before.txt") == b"employee-migration-tool\n"

        continued = scripted_turn(owner, cid, {"bash": "acc-migration-tool"}, {"text": "acc-migration-continued"})
        rows, view = replay(owner, cid)
        resumed = [row for row in rows if row["run_id"] == continued]
        assert anchor_from(resumed, engine, "assistant")["session_id"] == anchor["session_id"]
        assert any("employee-migration-tool" in output for output in tool_outputs(resumed, engine))

        # 选择的是迁移前的运行。源节点账号已删除，目标节点必须能独立完成分支。
        fork = command(owner, cid, {"type": "fork", "request_id": acc_name("fork"),
                                    "expected_revision": view["revision"], "anchor": anchor})
        target_chat = fork["result"]["target_chat_id"]
        branch_rows, _ = replay(owner, target_chat)
        assert branch_rows

        issue = new_issue(owner, space_id, assignee_type="employee", assignee_id=employee["id"],
                          description=fake({"bash": "acc-migration-tool > migrated-task.txt"}, HAND_IN, {"text": "done"}))
        run = wait_run(owner, issue["id"])
        assert run["status"] == "completed", run
        task_site = open_workspace(owner, employee, run_id=run["id"])
        assert task_site["node"]["id"] == _TARGET
        evidence = ticket(task_site).must("fs_read", {"workspace": task_site["focus"]["workspace"],
                                                    "path": "migrated-task.txt"})
        assert evidence["content"] == "employee-migration-tool\n"


@pytest.mark.case("C-29")
@pytest.mark.weekly
@pytest.mark.slow(1200)
def test_mixed_batch_migrates_twenty_accounts(cp: Cp, tmp_account) -> None:
    """大小账号混在同一批次，检查目标节点的身份、原文件和写权限。"""
    from uuid import uuid4

    from test_team_employee_workspace import open_workspace, ticket
    from test_team_employees import new_employee, space_with_employees

    owner = tmp_account("node_a").login()
    marker = {"workspace": "default", "path": "acc-migration-marker.txt"}
    with space_with_employees(cp, owner) as (sid, employees):
        people = {}
        items = []
        large_user = large_digest = ""
        for i in range(10):
            person = tmp_account("node_a")
            people[person.user_id] = person
            employee = new_employee(owner, sid, employees, engine="codex" if i % 2 else "claude")
            access = open_workspace(owner, employee)
            assert access["node"]["id"] == "node_a"
            for uid, node in [(person.user_id, person.login()), (employee["id"], ticket(access))]:
                # 新账号落库后，正在应用的上一轮节点心跳可能尚未包含它。
                deadline = time.monotonic() + 60
                while True:
                    response = node.rpc("fs_write", {**marker, "content": uid})
                    if response.ok:
                        break
                    detail = response.body.get("detail") if isinstance(response.body, dict) else None
                    code = detail.get("code") if isinstance(detail, dict) else response.code
                    assert code == "auth_assignment_stale" and time.monotonic() < deadline, (
                        uid, response.status, code,
                    )
                    time.sleep(1)
                if i == 0 and uid == person.user_id:
                    source_file = node.must("workspace_exec", {
                        "workspace": marker["workspace"],
                        "cmd": "head -c 1073741824 /dev/urandom > acc-bulk-large.bin && sha256sum acc-bulk-large.bin",
                    }, timeout=180)
                    assert source_file["exitCode"] == 0, source_file
                    large_user, large_digest = uid, source_file["stdout"].strip()
                plan = cp.must("admin_operator_migration_batch_preview", {"user_id": uid, "target_node_id": _TARGET})
                assert not plan["blockers"], plan
                items.append({k: plan[k] for k in ("user_id", "source_node_id", "source_revision")})

        assert len({item["user_id"] for item in items}) == 20
        start = time.monotonic()
        batch = cp.must("admin_operator_migration_batch_start", {
            "request_id": str(uuid4()), "target_node_id": _TARGET, "items": items,
        })["batch"]
        peak = 0
        peak_switching = 0
        light_switched_during_large_precopy = False
        switch_phases = {"freeze", "final", "commit", "verify", "flip", "evict"}
        while batch["state"] == "running" and time.monotonic() - start < 900:
            active = [item["migration"] for item in batch["items"] if item["state"] == "running"]
            peak = max(peak, len(active))
            switching = sum(job["phase"] in switch_phases for job in active)
            peak_switching = max(peak_switching, switching)
            large_phase = next((job["phase"] for job in active if job["user_id"] == large_user), None)
            if large_phase == "precopy" and switching:
                light_switched_during_large_precopy = True
            time.sleep(0.25)
            batch = cp.must("admin_operator_migration_batch_status", {"batch_id": batch["id"]})["batch"]
        elapsed = time.monotonic() - start
        assert batch["state"] == "finished", batch["id"]
        print(f"20 accounts: {elapsed:.2f}s, peak active: {peak}, peak switching: {peak_switching}, "
              f"light switched during large precopy: {light_switched_during_large_precopy}", flush=True)
        try:
            assert peak <= 4 and peak_switching <= 2
            assert [item["user_id"] for item in batch["items"]] == [item["user_id"] for item in items]
            failures = [(item["user_id"], item["reason"], item["migration"]) for item in batch["items"]
                        if item["state"] != "succeeded" or item["migration"]["phase"] != "done"]
            assert not failures, failures
            for uid, person in people.items():
                moved = person.login()
                assert moved.login["node"]["id"] == _TARGET
                assert moved.must("fs_read", marker)["content"] == uid
                moved.must("fs_write", {**marker, "content": "verified-" + uid})
                if uid == large_user:
                    target_file = moved.must("workspace_exec", {
                        "workspace": marker["workspace"], "cmd": "sha256sum acc-bulk-large.bin",
                    }, timeout=180)
                    assert target_file["exitCode"] == 0 and target_file["stdout"].strip() == large_digest, target_file
            for employee in employees:
                access = open_workspace(owner, employee)
                assert access["node"]["id"] == _TARGET
                moved = ticket(access)
                assert moved.must("fs_read", marker)["content"] == employee["id"]
                moved.must("fs_write", {**marker, "content": "verified-" + employee["id"]})
            print("Verified 10 human logins and 10 employee workspaces", flush=True)
        finally:
            for item in batch["items"]:
                job = item["migration"]
                if item["state"] == "succeeded":
                    cp.must("admin_operator_migrate_cleanup_source", {"migration_id": job["id"]})
                elif job and item["state"] == "failed" and not job["flipped"]:
                    cp.must("admin_operator_migrate_discard", {"migration_id": job["id"]})
