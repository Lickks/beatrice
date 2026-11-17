"""团队运行在真 MySQL 上的并发：SQLite 没有 REPEATABLE READ 快照，也不渲染 FOR UPDATE，测不出这些。"""

from __future__ import annotations

import os
import threading

from awb_cp.control_store import ControlStore
from awb_cp.team import models as tm
from awb_common.db import MysqlConfig
from team_harness import TeamHarness
from test_mysql_util import mysql_from_env, unique_db_name
from test_team_runs import enqueue, setup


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
