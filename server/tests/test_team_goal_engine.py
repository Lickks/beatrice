"""目标闭环（ADR-0032）：开轮、等运行、跑判据、进展 / 回退、退避、换路阶梯、环境失败、起草、自动达成、摘要、迁移。"""

from __future__ import annotations

import json
import uuid
from typing import Any

from sqlalchemy import create_engine, inspect, text

from awb_cp.control_store import ControlStore
from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, parse_iso, now_dt
from awb_cp.team.goal_checks import GoalCheckRunner
from awb_cp.team.goal_engine import BACKOFF, goal_prompt
from awb_cp.team.goals import ledger_update
from test_team_goals import MANUAL, Env


def cmd(pid: str, name: str = "tests", **extra: Any) -> dict:
    return {"kind": "command", "name": name, "command": f"run {name}", "project_id": pid, **extra}


def step(e: Env, gid: str) -> None:
    with e.h.ctx.session() as s:
        e.engine.step(s, s.get(tm.TeamGoal, gid))


def latest(e: Env, gid: str) -> tm.TeamGoalIteration:
    with e.h.ctx.session() as s:
        row = s.query(tm.TeamGoalIteration).filter_by(goal_id=gid).order_by(tm.TeamGoalIteration.seq.desc()).first()
        s.expunge(row)
        return row


def iterations(e: Env, gid: str) -> list[tm.TeamGoalIteration]:
    with e.h.ctx.session() as s:
        rows = s.query(tm.TeamGoalIteration).filter_by(goal_id=gid).order_by(tm.TeamGoalIteration.seq).all()
        for r in rows:
            s.expunge(r)
        return rows


def finish(e: Env, run_id: str, *, status: str = "completed", output: str = "", failure: str | None = None) -> None:
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        run.status, run.result_output, run.failure_reason, run.completed_at = status, output, failure, iso()


def write_ledger(e: Env, gid: str, employee: str | None = None, **args: Any) -> None:
    with e.h.ctx.session() as s:
        ledger_update(s, s.get(tm.TeamGoal, gid), args or {"attempts": [{"title": "x", "result": "partial"}]},
                      author_type="employee", author_id=employee or e.emp)


def checks(e: Env, gid: str, *replies: dict) -> None:
    queue = list(replies)
    GoalCheckRunner(e.h.ctx, node_call=lambda emp, method, params: queue.pop(0)).run_goal(gid)


def ok(output: str = "ok") -> dict:
    return {"exit_code": 0, "output": output, "timed_out": False, "ref": "abc"}


def fail(output: str = "boom") -> dict:
    return {"exit_code": 1, "output": output, "timed_out": False, "ref": "abc"}


def iterate(e: Env, gid: str, *replies: dict, output: str = "", ledger: bool = True) -> tm.TeamGoalIteration:
    """跑完整一轮：开轮 → 负责人运行结束 → 跑判据 → 结算。"""
    e.set_goal(gid, next_iteration_at=None)
    step(e, gid)
    it = latest(e, gid)
    assert it.phase == "running", it.phase
    if ledger:
        write_ledger(e, gid)
    finish(e, it.run_id, output=output)
    step(e, gid)
    if replies:
        assert latest(e, gid).phase == "verifying"
        checks(e, gid, *replies)
        step(e, gid)
    return latest(e, gid)


# ---------------------------------------------------------------------------


def test_iteration_waits_for_work_runs_checks_and_measures_progress() -> None:
    e = Env()
    pid = e.project()
    g = e.goal(checks=[cmd(pid, "unit"), cmd(pid, "coverage", metric={"pattern": r"coverage: (\d+)%", "target": 95}),
                       {"kind": "manual", "name": "report reads well"}])
    gid = g["id"]
    step(e, gid)
    it = latest(e, gid)
    assert (it.seq, it.role, it.phase, it.reasons_json) == (1, "work", "running", ["created"])
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, it.run_id)
        assert (run.kind, run.goal_id, run.employee_id, run.status) == ("goal", gid, e.emp, "queued")
        assert run.context_json["goal_role"] == "work" and run.context_json["goal_iteration_id"] == it.id
        assert "created and handed to you" in run.handoff_note
        prompt = goal_prompt(s, run)
    assert "Work ledger" in prompt and "run coverage" in prompt and "/coverage: (\\d+)%/" in prompt
    assert e.get(gid).pending_reasons_json == []
    assert e.detail(gid)["wait"]["kind"] == "iterating"
    step(e, gid)  # 运行还没完：不动
    assert len(iterations(e, gid)) == 1
    # 负责人派了一个任务运行出去：这一轮等它
    work = f"trun_{uuid.uuid4().hex}"
    with e.h.ctx.session() as s:
        s.add(tm.TeamRun(id=work, space_id=e.space, employee_id=e.emp2, kind="issue", goal_id=gid, status="queued",
                         trigger_source="assign", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                         context_json={}, issue_snapshot_json={}, engine="claude", created_at=iso()))
    write_ledger(e, gid)
    finish(e, it.run_id)
    step(e, gid)
    assert latest(e, gid).phase == "work" and e.detail(gid)["wait"] == {"iteration": 1, "role": "work",
                                                                        "kind": "work", "runs": 1}
    finish(e, work)
    step(e, gid)
    assert latest(e, gid).phase == "verifying" and e.get(gid).checks_purpose == "iteration"
    checks(e, gid, ok(), ok("coverage: 80%"))
    d = e.detail(gid)
    assert [(c["state"], c["metric_value"]) for c in d["checks"]] == [("passed", None), ("failed", 80.0), ("pending", None)]
    step(e, gid)
    it = latest(e, gid)
    assert (it.phase, it.passed, it.total, it.progress) == ("done", 1, 2, True)
    row = e.get(gid)
    assert (row.best_passed, row.ladder_level, row.idle_level) == (1, 0, 0)
    assert parse_iso(row.next_iteration_at) <= now_dt()
    with e.h.ctx.session() as s:
        results = s.query(tm.TeamGoalCheckResult).filter_by(iteration_id=it.id).all()
        assert sorted(r.state for r in results) == ["failed", "passed"]
    # 第 2 轮：指标从 80 到 85 —— 进展
    it = iterate(e, gid, ok(), ok("coverage: 85%"))
    assert (it.seq, it.progress) == (2, True)
    # 第 3 轮：原地不动 —— 无进展，开始退避
    it = iterate(e, gid, ok(), ok("coverage: 85%"))
    assert it.progress is False
    row = e.get(gid)
    assert (row.no_progress, row.idle_level) == (1, 1)
    assert e.detail(gid)["wait"]["kind"] == "backoff"
    step(e, gid)  # 退避期内不开轮
    assert len(iterations(e, gid)) == 3
    # 第 4 轮：全过 → 待验收，推提出人
    it = iterate(e, gid, ok(), ok("coverage: 96%"))
    d = e.detail(gid)
    assert d["status"] == "verified" and d["verified_at"] and d["wait"] == {"kind": "accept"}
    assert ("goal_verified", "action_required") in e.inbox(e.alice)
    assert [i["seq"] for i in d["iterations"]] == [4, 3, 2, 1]


def test_events_cut_the_backoff_and_hourly_cap() -> None:
    e = Env()
    pid = e.project()
    g = e.goal(checks=[cmd(pid)])
    gid = g["id"]
    iterate(e, gid, fail())
    iterate(e, gid, fail())
    row = e.get(gid)
    assert row.idle_level == 2 and parse_iso(row.next_iteration_at) > now_dt()
    issue = e.post(f"/spaces/{e.space}/issues", {"title": "child", "goal_id": gid})
    e.req("PATCH", f"/issues/{issue['id']}", {"status": "in_review"})
    row = e.get(gid)
    assert row.pending_reasons_json == ["issue_in_review"] and row.idle_level == 0
    step(e, gid)
    assert latest(e, gid).reasons_json == ["issue_in_review"]
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, latest(e, gid).run_id)
        assert "child — waits for your acceptance" not in goal_prompt(s, run)  # 人建的任务留给人
    # 每小时自动开轮上限：事件不是人发起的就不再开
    finish(e, latest(e, gid).run_id)
    with e.h.ctx.session() as s:
        s.query(tm.TeamGoalIteration).filter_by(goal_id=gid, phase="running").update({"phase": "done"})
        for seq in range(10, 16):
            s.add(tm.TeamGoalIteration(id=f"tgit_{seq}", goal_id=gid, space_id=e.space, seq=seq, role="work",
                                       reasons_json=[], phase="done", regressed_json=[], started_at=iso()))
    with e.h.ctx.session() as s:
        e.engine.mark_event(s, s.get(tm.TeamGoal, gid), "issue_done")
    step(e, gid)
    assert latest(e, gid).seq == 15 and parse_iso(e.get(gid).next_iteration_at) > now_dt()
    e.post(f"/goals/{gid}/comments", {"content": "go on"})  # 人发起的不受上限
    step(e, gid)
    assert latest(e, gid).seq == 16 and "comment" in latest(e, gid).reasons_json


def test_ladder_starts_over_in_a_fresh_session_then_escalates() -> None:
    e = Env()
    e.employee("Cody", engine="codex")  # 空间里有别的引擎也不找人：阶梯只靠负责人自己
    pid = e.project()
    g = e.goal(checks=[cmd(pid)], stall_threshold=2)
    gid = g["id"]
    first = iterate(e, gid, fail())
    assert e.get(gid).ladder_level == 0 and e.get(gid).idle_level == 1
    iterate(e, gid, fail())
    row = e.get(gid)
    assert row.ladder_level == 1 and row.idle_level == 0  # 升一级就立刻重来，不退避
    assert parse_iso(row.next_iteration_at) <= now_dt()
    assert [u["event"] for u in e.detail(gid)["updates"]][-1] == "ladder"
    # 第 1 级：负责人在新会话里只凭账本重来；这一轮作废（环境问题）就再重来一次
    step(e, gid)
    it = latest(e, gid)
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, it.run_id)
        assert (it.role, run.employee_id, run.force_fresh_session) == ("restart", e.emp, True)
        assert run.employee_id == s.get(tm.TeamRun, first.run_id).employee_id
        assert "Starting over" in goal_prompt(s, run)
    finish(e, it.run_id, status="failed", failure="runtime_offline")
    step(e, gid)
    assert latest(e, gid).phase == "abandoned"
    it = iterate(e, gid, fail())
    assert it.role == "restart" and e.get(gid).ladder_level == 1
    # 重来之后这一级里接着新会话推进，不再每轮清空
    it = iterate(e, gid, fail())
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, it.run_id)
        assert (it.role, run.force_fresh_session) == ("work", False)
        assert "Starting over" not in goal_prompt(s, run)
    assert e.get(gid).ladder_level == 2
    # 第 2 级：最后一轮要员工交决策包；没交也照样暂停找人
    e.set_goal(gid, next_iteration_at=None)
    step(e, gid)
    it = latest(e, gid)
    assert it.role == "escalate"
    with e.h.ctx.session() as s:
        assert "Escalation level 2" in goal_prompt(s, s.get(tm.TeamRun, it.run_id))
    finish(e, it.run_id, output="I am stuck: the clock cannot be mocked")
    step(e, gid)
    d = e.detail(gid)
    assert d["pause_reason"] == "escalated" and "clock cannot be mocked" in d["pause_detail"]["summary"]
    assert ("goal_paused", "action_required") in e.inbox(e.alice)
    e.post(f"/goals/{gid}/comments", {"content": "skip that test"})
    row = e.get(gid)
    assert row.paused_at is None and row.ladder_level == 0 and "resumed" in row.pending_reasons_json


def test_environment_failures_do_not_count_and_retries_are_followed() -> None:
    e = Env()
    pid = e.project()
    g = e.goal(checks=[cmd(pid)])
    gid = g["id"]
    step(e, gid)
    it = latest(e, gid)
    retry = f"trun_{uuid.uuid4().hex}"
    finish(e, it.run_id, status="failed", failure="agent_error.provider_network")
    with e.h.ctx.session() as s:  # 平台自动重试的那次
        s.add(tm.TeamRun(id=retry, space_id=e.space, employee_id=e.emp, kind="goal", goal_id=gid, status="queued",
                         trigger_source="goal", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                         context_json={}, issue_snapshot_json={}, engine="claude", retry_of_run_id=it.run_id,
                         created_at=iso()))
    step(e, gid)
    assert latest(e, gid).phase == "running" and e.detail(gid)["wait"]["run_id"] == retry
    finish(e, retry, status="failed", failure="runtime_offline")
    step(e, gid)
    it = latest(e, gid)
    row = e.get(gid)
    assert it.phase == "abandoned" and (row.no_progress, row.idle_level) == (0, 1)
    assert 50 <= (parse_iso(row.next_iteration_at) - now_dt()).total_seconds() <= BACKOFF[1]
    # 任务本身失败：算一轮无进展，失败原因进账本
    e.set_goal(gid, next_iteration_at=None)
    step(e, gid)
    finish(e, latest(e, gid).run_id, status="failed", failure="agent_error.tool")
    step(e, gid)
    checks(e, gid, fail())
    step(e, gid)
    assert e.get(gid).no_progress == 1
    attempt = e.detail(gid)["ledger"]["attempts"][0]
    assert attempt["status"] == "partial" and "agent_error.tool" in attempt["detail"]


def test_missing_ledger_falls_back_and_counts_as_no_progress() -> None:
    e = Env()
    g = e.goal(checks=MANUAL)
    gid = g["id"]
    it = iterate(e, gid, output="Did a few things\nmore", ledger=False)
    assert (it.ledger_missing, it.progress) == (True, False)
    attempt = e.detail(gid)["ledger"]["attempts"][0]
    assert (attempt["title"], attempt["status"]) == ("Did a few things", "partial")
    # 没有命令检查的目标看里程碑
    e.set_goal(gid, next_iteration_at=None)
    step(e, gid)
    write_ledger(e, gid, milestones=[{"title": "draft written", "status": "done"}])
    finish(e, latest(e, gid).run_id)
    step(e, gid)
    assert latest(e, gid).progress is True and e.get(gid).no_progress == 0


def test_regression_goes_into_the_ledger() -> None:
    e = Env()
    pid = e.project()
    g = e.goal(checks=[cmd(pid, "unit"), cmd(pid, "lint")])
    gid = g["id"]
    iterate(e, gid, ok(), fail())
    it = iterate(e, gid, fail(), fail())
    assert it.regressed_json == ["unit"] and it.progress is False
    attempt = e.detail(gid)["ledger"]["attempts"][0]
    assert attempt["status"] == "regressed" and "unit" in attempt["title"]
    e.set_goal(gid, next_iteration_at=None)
    step(e, gid)
    with e.h.ctx.session() as s:
        assert "[regressed] Checks got worse: unit" in goal_prompt(s, s.get(tm.TeamRun, latest(e, gid).run_id))


def test_drafting_runs_once_then_waits_for_confirmation() -> None:
    e = Env()
    g = e.goal(checks=[])
    gid = g["id"]
    step(e, gid)
    it = latest(e, gid)
    assert it.role == "draft"
    with e.h.ctx.session() as s:
        assert "goal_verifier_propose" in goal_prompt(s, s.get(tm.TeamRun, it.run_id))
    finish(e, it.run_id)
    step(e, gid)
    step(e, gid)
    assert [i.phase for i in iterations(e, gid)] == ["done"] and e.detail(gid)["wait"] == {"kind": "confirm"}
    e.post(f"/goals/{gid}/checks", {"kind": "manual", "name": "ok"})
    e.post(f"/goals/{gid}/confirm-verifier")
    step(e, gid)
    assert latest(e, gid).role == "work" and latest(e, gid).seq == 2


def test_command_only_verifier_achieves_by_itself_and_paused_goals_do_not_iterate() -> None:
    e = Env()
    pid = e.project()
    g = e.goal(checks=[cmd(pid)])
    iterate(e, g["id"], ok())
    d = e.detail(g["id"])
    assert d["status"] == "achieved" and ("goal_achieved", "info") in e.inbox(e.alice)
    looked = e.goal(checks=[cmd(pid), {"kind": "manual", "name": "demo looks right"}])  # 有人工检查：等人验收
    iterate(e, looked["id"], ok())
    assert e.detail(looked["id"])["status"] == "verified" and ("goal_verified", "action_required") in e.inbox(e.alice)
    other = e.goal(checks=[cmd(pid)])
    e.set_goal(other["id"], paused_at=iso(), pause_reason="budget")
    step(e, other["id"])
    assert iterations(e, other["id"]) == []


def test_digest_and_budget_warning() -> None:
    e = Env()
    pid = e.project()
    g = e.goal(checks=[cmd(pid)], token_budget=1000)
    gid = g["id"]
    iterate(e, gid, fail())
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    assert ("goal_digest", "info") not in e.inbox(e.alice)  # 还不到一天
    e.set_goal(gid, created_at=iso_after(-90000))
    with e.h.ctx.session() as s:
        s.query(tm.TeamGoalIteration).filter_by(goal_id=gid).update({"started_at": iso_after(-80000)})
        s.add(tm.TeamRun(id=f"trun_{uuid.uuid4().hex}", space_id=e.space, employee_id=e.emp, kind="issue",
                         goal_id=gid, status="completed", trigger_source="assign", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                         input_tokens=600, created_at=iso(), completed_at=iso()))
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    with e.h.ctx.session() as s:
        items = {r.type: r for r in s.query(tm.TeamInboxItem).filter_by(recipient_id=e.alice["id"]).all()}
    assert items["goal_digest"].severity == "info" and "checks passing: 0/1" in items["goal_digest"].body
    assert items["goal_budget_warning"].severity == "attention"
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    with e.h.ctx.session() as s:  # 一天只发一条摘要、预警只发一次
        assert s.query(tm.TeamInboxItem).filter_by(recipient_id=e.alice["id"], type="goal_digest").count() == 1
        assert s.query(tm.TeamInboxItem).filter_by(recipient_id=e.alice["id"], type="goal_budget_warning").count() == 1


#: 1.6.0 的委托单列（ORM 已删）
LEGACY_CONTRACT = (("scope", "TEXT NOT NULL DEFAULT ''"), ("scope_project_ids_json", "JSON NOT NULL DEFAULT '[]'"),
                   ("constraints", "TEXT NOT NULL DEFAULT ''"), ("protected_paths_json", "JSON NOT NULL DEFAULT '[]'"),
                   ("ssh_hosts_json", "JSON"), ("contract_version", "INTEGER NOT NULL DEFAULT 1"))


def add_legacy_contract(conn: Any) -> None:
    for col, ddl in LEGACY_CONTRACT:
        conn.execute(text(f"ALTER TABLE team_goals ADD COLUMN {col} {ddl}"))
    conn.execute(text("CREATE TABLE team_goal_contract_versions (id VARCHAR(64), goal_id VARCHAR(64))"))


def test_startup_migrates_old_goals() -> None:
    """1.6.0 的目标：状态改名、关键结果转人工检查、计划和汇报进账本、停止条件并进约束（再随委托单并进描述），再删旧列旧表。"""
    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        add_legacy_contract(conn)
        for col, ddl in (("require_plan_confirm", "BOOLEAN NOT NULL DEFAULT 1"), ("plan", "TEXT"),
                         ("plan_confirmed_at", "VARCHAR(40)"), ("plan_confirmed_by", "VARCHAR(64)"),
                         ("submitted_at", "VARCHAR(40)"), ("stop_when", "TEXT"), ("next_review_at", "VARCHAR(40)"),
                         ("require_merge_approval", "BOOLEAN NOT NULL DEFAULT 1")):
            conn.execute(text(f"ALTER TABLE team_goals ADD COLUMN {col} {ddl}"))
        conn.execute(text("CREATE INDEX idx_team_goals_review ON team_goals (status, next_review_at)"))
        for col in ("achievements", "next_steps", "abandoned"):
            conn.execute(text(f"ALTER TABLE team_goal_updates ADD COLUMN {col} TEXT"))
        conn.execute(text("CREATE TABLE team_goal_key_results (id VARCHAR(64), goal_id VARCHAR(64), "
                          "space_id VARCHAR(64), name VARCHAR(256), comparator VARCHAR(8), target_value FLOAT, "
                          "current_value FLOAT, unit VARCHAR(32), position FLOAT)"))
        conn.execute(text("CREATE TABLE team_goal_kr_changes (id VARCHAR(64))"))
        for gid, status, approval in (("g1", "planning", 1), ("g2", "active", 0), ("g3", "in_review", 1)):
            conn.execute(text(
                "INSERT INTO team_goals (id, space_id, title, description, status, owner_type, owner_id, proposer_id, "
                "created_by_type, created_by_id, stall_threshold, scope, scope_project_ids_json, constraints, "
                "protected_paths_json, contract_version, revision, created_at, updated_at, require_plan_confirm, "
                "plan, plan_confirmed_at, plan_confirmed_by, submitted_at, stop_when, require_merge_approval, "
                "pending_reasons_json) VALUES "
                "(:id, 's', 'T', '', :st, 'employee', 'e', 'u', 'member', 'u', 3, '', '[]', 'keep API', '[]', 1, 1, "
                "'t', 't', 1, :plan, 'c1', 'u', 's1', :stop, :ap, '[\"x\"]')"),
                {"id": gid, "st": status, "ap": approval, "plan": "1. do it" if gid == "g1" else "",
                 "stop": "the API changes" if gid == "g2" else ""})
        conn.execute(text("INSERT INTO team_goal_key_results VALUES ('k1', 'g2', 's', 'coverage', 'gte', 95, 96, "
                          "'%', 0), ('k2', 'g2', 's', 'bugs', 'lte', 0, 3, '', 1)"))
        conn.execute(text("INSERT INTO team_goal_updates (id, goal_id, space_id, kind, author_type, author_id, "
                          "content, event, created_at, achievements, next_steps, abandoned) VALUES ('u1', 'g2', 's', "
                          "'report', 'employee', 'e', 'round 1', '', 't', 'wrote tests', 'more', 'mocks'), "
                          "('u2', 'g2', 's', 'comment', 'member', 'u', 'hi', '', 't', '', '', '')"))
    ControlStore(engine=engine)
    cols = {c["name"] for c in inspect(engine).get_columns("team_goals")}
    assert not cols & {"require_plan_confirm", "plan", "stop_when", "require_merge_approval", "next_review_at",
                       "constraints"}
    assert not {"team_goal_key_results", "team_goal_kr_changes"} & set(inspect(engine).get_table_names())
    with engine.connect() as conn:
        goals = {r.id: r for r in conn.execute(text(
            "SELECT id, status, verifier_confirmed_at, verified_at, description FROM team_goals"))}
        assert [goals[i].status for i in ("g1", "g2", "g3")] == ["drafting", "running", "verified"]
        assert (goals["g3"].verifier_confirmed_at, goals["g3"].verified_at) == ("c1", "s1")
        assert goals["g1"].description == "Constraints: keep API"
        assert goals["g2"].description == "Constraints: keep API\nStop and ask when: the API changes"
        checks = conn.execute(text("SELECT name, kind, state FROM team_goal_checks WHERE goal_id = 'g2' "
                                   "ORDER BY position")).all()
        assert [tuple(c) for c in checks] == [("coverage >= 95%", "manual", "passed"), ("bugs <= 0", "manual", "pending")]
        ledger = conn.execute(text("SELECT goal_id, kind, title, detail FROM team_goal_ledger ORDER BY goal_id")).all()
        assert [(r.goal_id, r.kind, r.title) for r in ledger] == [("g1", "milestone", "Plan"), ("g2", "attempt", "round 1")]
        assert "Done: wrote tests" in ledger[1].detail and "Dropped: mocks" in ledger[1].detail
        assert [r.kind for r in conn.execute(text("SELECT kind FROM team_goal_updates"))] == ["comment"]
    ControlStore(engine=engine)  # 可重入


def test_startup_detaches_sub_goals() -> None:
    """不再有子目标：存量子目标变成独立目标，没设额度的沿用最近一级上级的额度，再删 parent_id 和它的索引。"""
    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        add_legacy_contract(conn)
        conn.execute(text("ALTER TABLE team_goals ADD COLUMN parent_id VARCHAR(64)"))
        conn.execute(text("CREATE INDEX idx_team_goals_parent ON team_goals (parent_id)"))
        for gid, parent, budget in (("root", None, 1000), ("mid", "root", None), ("leaf", "mid", None),
                                    ("own", "root", 50), ("free", None, None)):
            conn.execute(text(
                "INSERT INTO team_goals (id, space_id, parent_id, title, description, status, owner_type, owner_id, "
                "proposer_id, created_by_type, created_by_id, stall_threshold, scope, scope_project_ids_json, "
                "constraints, protected_paths_json, contract_version, revision, created_at, updated_at, "
                "pending_reasons_json, token_budget) VALUES (:id, 's', :p, 'T', '', 'running', 'employee', 'e', 'u', "
                "'member', 'u', 3, '', '[]', '', '[]', 1, 1, 't', 't', '[]', :b)"), {"id": gid, "p": parent, "b": budget})
    ControlStore(engine=engine)
    assert "parent_id" not in {c["name"] for c in inspect(engine).get_columns("team_goals")}
    with engine.connect() as conn:
        budgets = dict(conn.execute(text("SELECT id, token_budget FROM team_goals")).all())
    assert budgets == {"root": 1000, "mid": 1000, "leaf": 1000, "own": 50, "free": None}
    ControlStore(engine=engine)  # 可重入


def test_startup_folds_the_contract_into_the_goal() -> None:
    """没有委托单了：范围、约束并进描述；不许改的文件并进第一条命令检查（没有的写进描述）；版本表删掉；
    「委托单已修改」改成「目标已修改」；模板快照里的目标一并摊开。"""
    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        add_legacy_contract(conn)
        for gid, desc, scope, cons, paths in (("c1", "ship A", "auth only", "no deps", '["infra/", "ci.sh"]'),
                                              ("c2", "", "", "", '["docs/"]'), ("c3", "plain", "", "", "[]")):
            conn.execute(text(
                "INSERT INTO team_goals (id, space_id, title, description, status, owner_type, owner_id, proposer_id, "
                "created_by_type, created_by_id, stall_threshold, scope, constraints, protected_paths_json, revision, "
                "created_at, updated_at, pending_reasons_json, token_budget) VALUES (:id, 's', 'T', :d, 'running', "
                "'employee', 'e', 'u', 'member', 'u', 3, :sc, :co, :pp, 1, 't', 't', '[]', 10)"),
                {"id": gid, "d": desc, "sc": scope, "co": cons, "pp": paths})
        for cid, gid, kind, pos, protects in (("k0", "c1", "manual", 0, "[]"), ("k1", "c1", "command", 1, '["ci.sh"]'),
                                              ("k2", "c1", "command", 2, "[]"), ("k3", "c2", "manual", 0, "[]")):
            conn.execute(text(
                "INSERT INTO team_goal_checks (id, goal_id, space_id, kind, name, command, timeout_seconds, position, "
                "state, output, ref, protects_json, created_at, updated_at) VALUES (:id, :g, 's', :k, 'c', 'true', "
                "600, :p, 'pending', '', '', :pr, 't', 't')"), {"id": cid, "g": gid, "k": kind, "p": pos, "pr": protects})
        conn.execute(text("INSERT INTO team_goal_updates (id, goal_id, space_id, kind, author_type, author_id, content, "
                          "event, created_at) VALUES ('u1', 'c1', 's', 'system', 'member', 'u', 'v2: scope, checks', "
                          "'contract_updated', 't')"))
        template = {"goals": [{"key": "g1", "title": "T", "description": "d", "auto_achieve": True,
                               "contract": {"scope": "auth", "constraints": "", "protected_paths": ["infra/"],
                                            "token_budget": 500, "merge_policy": "approve"},
                               "checks": [{"kind": "manual", "name": "m"},
                                          {"kind": "command", "name": "c", "protects": ["x"]}]}]}
        conn.execute(text("INSERT INTO team_templates (id, name, description, source_space_id, published_by, status, "
                          "content_json, summary_json, install_count, created_at, updated_at) VALUES ('tpl1', 'n', '', "
                          "'s', 'u', 'published', :c, '{}', 0, 't', 't')"),
                     {"c": json.dumps(template)})
    ControlStore(engine=engine)
    assert not {c for c, _ in LEGACY_CONTRACT} & {c["name"] for c in inspect(engine).get_columns("team_goals")}
    assert "team_goal_contract_versions" not in inspect(engine).get_table_names()
    with engine.connect() as conn:
        desc = dict(conn.execute(text("SELECT id, description FROM team_goals")).all())
        assert desc == {"c1": "ship A\n\nScope: auth only\n\nConstraints: no deps", "c2": "Protected files: docs/",
                        "c3": "plain"}
        protects = {r.id: json.loads(r.protects_json) for r in conn.execute(text(
            "SELECT id, protects_json FROM team_goal_checks"))}
        assert protects == {"k0": [], "k1": ["ci.sh", "infra/"], "k2": [], "k3": []}
        assert tuple(conn.execute(text("SELECT event, content FROM team_goal_updates")).one()) == \
            ("goal_changed", "scope, checks")
        goal = json.loads(conn.execute(text("SELECT content_json FROM team_templates")).scalar())["goals"][0]
        assert goal == {"key": "g1", "title": "T", "description": "d\n\nScope: auth", "token_budget": 500,
                        "checks": [{"kind": "manual", "name": "m"},
                                   {"kind": "command", "name": "c", "protects": ["x", "infra/"]}]}
    ControlStore(engine=engine)  # 可重入


def test_cancel_or_delete_goal_cancels_its_queued_run() -> None:
    e = Env()
    for close in ("cancel", "delete"):
        g = e.goal()
        step(e, g["id"])
        run_id = latest(e, g["id"]).run_id
        if close == "cancel":
            e.post(f"/goals/{g['id']}/cancel")
        else:
            assert e.req("DELETE", f"/goals/{g['id']}").status_code == 200
        with e.h.ctx.session() as s:
            assert s.get(tm.TeamRun, run_id).status == "cancelled", close


def test_deleting_the_space_removes_goal_tables() -> None:
    e = Env()
    pid = e.project()
    g = e.goal(checks=[cmd(pid)])
    iterate(e, g["id"], fail())
    with e.h.ctx.session() as s:
        for model in (tm.TeamGoalIteration, tm.TeamGoalCheckResult, tm.TeamGoalLedgerEntry):
            assert s.query(model).filter_by(space_id=e.space).count() > 0, model
    assert e.req("DELETE", f"/spaces/{e.space}").status_code == 200
    with e.h.ctx.session() as s:
        for model in (tm.TeamGoal, tm.TeamGoalCheck, tm.TeamGoalIteration, tm.TeamGoalCheckResult,
                      tm.TeamGoalLedgerEntry, tm.TeamGoalUpdate):
            assert s.query(model).filter_by(space_id=e.space).count() == 0, model
