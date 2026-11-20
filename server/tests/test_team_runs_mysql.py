"""团队运行在真 MySQL 上的并发：SQLite 没有 REPEATABLE READ 快照，也不渲染 FOR UPDATE，测不出这些。"""

from __future__ import annotations

import os
import threading

from awb_cp.control_store import ControlStore
from awb_cp.team import issues, models as tm
from awb_common.db import MysqlConfig
from team_harness import TeamHarness
from test_mysql_util import mysql_from_env, unique_db_name
from test_team_runs import enqueue, setup
from test_team_triggers import Env


def _mysql_harness(name: str) -> TeamHarness:
    base = mysql_from_env()
    config = MysqlConfig.from_parts(
        host=base.host, port=base.port, user="root",
        password=os.environ.get("MYSQL_ROOT_PASSWORD", "awbroot"),
        database=unique_db_name(name), create_database=True,
    )
    return TeamHarness(store=ControlStore(config))


def test_two_concurrent_retries_of_one_run_start_only_one_new_run() -> None:
    """两个人同时点「重试」：两个事务都先读过别的行（快照已建），后到的那个也要看到先到的刚起的新运行。"""
    h = _mysql_harness("beatrice_team_retry_race")
    x = setup(h)
    first = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:
        s.get(tm.TeamRun, first).status = "failed"
    both_read = threading.Barrier(2, timeout=30)
    results: list[dict] = []
    errors: list[BaseException] = []

    def retry(actor: dict) -> None:
        try:
            with h.ctx.session() as s:
                run = s.get(tm.TeamRun, first)
                s.get(tm.TeamEmployee, x.emp)  # 普通读：REPEATABLE READ 的快照从这里定下
                both_read.wait()
                results.append(x.runs.retry_run(s, run, actor_type="member", actor_id=actor["id"],
                                                originator_user_id=actor["id"], fresh=False))
        except BaseException as exc:  # noqa: BLE001 - 交给主线程断言
            errors.append(exc)

    threads = [threading.Thread(target=retry, args=(u,)) for u in (x.alice, x.bob)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    assert not errors, errors
    with h.ctx.session() as s:
        retries = s.query(tm.TeamRun).filter(tm.TeamRun.rerun_of_run_id == first).count()
    assert retries == 1, results
    assert sorted(r["reason"] for r in results) == ["already_retried", "queued"]
    assert len({r["run_id"] for r in results}) == 1


def test_child_stage_wakeup_uses_current_progress_when_adding_and_closing_overlap() -> None:
    h = _mysql_harness("beatrice_child_stage_race")
    e = Env(h)
    parent = e.issue(assignee_type="employee", assignee_id=e.employee())
    parent_id = parent["id"]
    first = e.issue(parent_id=parent_id, stage=1)
    second = e.issue(parent_id=parent_id, stage=2, status="backlog")
    e.cancel_all(parent_id)
    e.patch(first["id"], status="done")
    e.cancel_all(parent_id)

    def wakeups() -> list[str]:
        return [r.context_json["fingerprint"] for r in e.runs_of(parent_id, trigger_source="child_done")]

    with h.ctx.session() as adding:
        # 新建请求的权限预读建立了早于阶段 2 完成的 MySQL 快照。
        adding.get(tm.TeamSpace, e.space)
        e.patch(second["id"], status="done")
        third = issues.create_issue(adding, h.ctx, space_id=e.space, actor_type="member", actor_id=e.alice["id"],
                                    allow_duplicate=True, fields={"title": "Phase 3", "parent_id": parent_id,
                                                                  "stage": 3, "status": "backlog"})
        third_id = third.id
    assert wakeups() == ["stage:1", "all"]
    e.cancel_all(parent_id)

    # 反向交错：关闭请求先读到还没有下一阶段，新建请求先提交。
    with h.ctx.session() as closing:
        closing.get(tm.TeamIssue, third_id)
        fourth = e.issue(parent_id=parent_id, stage=4, status="backlog")
        issues.update_issue(closing, h.ctx, third_id, actor_type="member", actor_id=e.alice["id"],
                            fields={"status": "done"})
    assert wakeups() == ["stage:1", "all", "stage:3"]
    e.cancel_all(parent_id)
    e.patch(fourth["id"], status="done")
    assert wakeups() == ["stage:1", "all", "stage:3", "all"]
