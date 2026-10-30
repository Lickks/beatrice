"""第 32 项（主 agent 部分）：唤醒负责人、复盘结算与停滞、截止提醒、兜底汇报、目标上下文。"""

from __future__ import annotations

from datetime import date, timedelta
from types import SimpleNamespace

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_id
from awb_cp.team.inbox import item_view
from team_harness import TeamHarness
from test_team_runs import node, poll, setup


def make_goal(h: TeamHarness, x: SimpleNamespace, *, owner_type: str = "employee", owner_id: str | None = None,
              status: str = "active", threshold: int = 3, interval: int | None = 86400,
              due: str | None = None) -> str:
    gid = new_id("tgl")
    with h.ctx.session() as s:
        s.add(tm.TeamGoal(id=gid, space_id="tsp", title="Sign off module A", description="verify A", status=status,
                          owner_type=owner_type, owner_id=owner_id or x.emp, proposer_id=x.alice["id"],
                          created_by_type="member", created_by_id=x.alice["id"], due_date=due,
                          review_interval_seconds=interval, stall_threshold=threshold, require_plan_confirm=True,
                          plan="", created_at=iso(), updated_at=iso()))
        s.add(tm.TeamGoalKeyResult(id=f"{gid}-kr1", goal_id=gid, space_id="tsp", name="coverage", comparator="gte",
                                   target_value=95, current_value=40, start_value=40, unit="%", created_at=iso(),
                                   updated_at=iso()))
        s.get(tm.TeamIssue, "tis").goal_id = gid
    return gid


def wake(h: TeamHarness, gid: str, reason: str) -> str | None:
    with h.ctx.session() as s:
        return h.ctx.services["goal_reviews"].wake(s, s.get(tm.TeamGoal, gid), reason)


def goal_runs(h: TeamHarness, gid: str) -> list[tm.TeamRun]:
    with h.ctx.session() as s:
        rows = list(s.scalars(select(tm.TeamRun).where(tm.TeamRun.goal_id == gid, tm.TeamRun.kind == "goal")
                              .order_by(tm.TeamRun.created_at)))
        s.expunge_all()
        return rows


def goal_run(h: TeamHarness, gid: str, *reasons: str) -> str:
    """直接落一条已结束的目标运行，``goal_reasons`` 记它是被什么叫醒的。"""
    run_id = new_id("trn")
    with h.ctx.session() as s:
        goal = s.get(tm.TeamGoal, gid)
        s.add(tm.TeamRun(id=run_id, space_id="tsp", employee_id=goal.owner_id, kind="goal", goal_id=gid,
                         status="completed", trigger_source="goal", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={"goal_reasons": list(reasons)},
                         issue_snapshot_json={}, engine="claude", model="m1", created_at=iso()))
    return run_id


def report(h: TeamHarness, gid: str, *, change_to: float | None = None, decisions: list[str] | None = None,
           run_id: str | None = None) -> None:
    """模拟 goals.py：可选先改关键结果，再写一条汇报并发 goal.reported。"""
    from awb_cp.team.goals import report_kr_changes

    with h.ctx.session() as s:
        goal = s.get(tm.TeamGoal, gid)
        if change_to is not None:
            kr = s.get(tm.TeamGoalKeyResult, f"{gid}-kr1")
            s.add(tm.TeamGoalKeyResultChange(id=new_id("tgc"), goal_id=gid, key_result_id=kr.id,
                                             prev_value=kr.current_value, value=change_to,
                                             evidence_json=[{"type": "ci", "url": "https://ci/1"}], note="",
                                             actor_type="employee", actor_id=goal.owner_id, created_at=iso()))
            kr.current_value = change_to
            s.flush()
        row = tm.TeamGoalUpdate(id=new_id("tgu"), goal_id=gid, space_id="tsp", kind="report", author_type="employee",
                                run_id=run_id,
                                author_id=goal.owner_id, content="", achievements="a", next_steps="n", risks="",
                                decisions_json=decisions or [], kr_changes_json=report_kr_changes(s, goal),
                                event="", created_at=iso())
        s.add(row)
        s.flush()
        h.ctx.bus.emit(s, "goal.reported", goal=goal, update=row, actor_type="employee", actor_id=goal.owner_id,
                       run_id=None)


def inbox(h: TeamHarness, kind: str) -> list[str]:
    with h.ctx.session() as s:
        return [i.recipient_id for i in s.scalars(select(tm.TeamInboxItem).where(tm.TeamInboxItem.type == kind))]


def test_wake_enqueues_goal_run_and_coalesces() -> None:
    h = TeamHarness()
    x = setup(h)
    gid = make_goal(h, x)
    first = wake(h, gid, "interval")
    assert first and wake(h, gid, "issue_done") == first
    [run] = goal_runs(h, gid)
    assert run.employee_id == x.emp and run.originator_user_id == x.alice["id"]
    assert run.context_json["goal_reasons"] == ["interval", "issue_done"]
    assert "Scheduled review" in run.handoff_note and "completed" in run.handoff_note

    # 领取：目标运行落在 team-goal-* scratch 工作区，prompt 带关键结果
    cmds = [c for c in poll(h) if c["type"] == "run"]
    payload = cmds[0]["run"]
    assert payload["kind"] == "goal" and payload["workspace"]["workspace"].startswith("team-goal-")
    assert "coverage: current 40 %" in payload["prompt"] and "goal_report_create" in payload["brief"]

    # 同一目标正在跑：新的一次排队等它，不并发
    second = wake(h, gid, "comment")
    assert second and second != first
    assert [c for c in poll(h) if c["type"] == "run"] == []


def test_squad_owner_wakes_leader() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.add(tm.TeamSquad(id="tsq", space_id="tsp", name="Verif", leader_id=x.emp, creator_id=x.alice["id"],
                           created_at=iso(), updated_at=iso()))
    gid = make_goal(h, x, owner_type="squad", owner_id="tsq")
    wake(h, gid, "created")
    [run] = goal_runs(h, gid)
    assert run.employee_id == x.emp and run.is_leader and run.squad_id == "tsq"


def test_closed_or_review_goal_only_woken_by_humans() -> None:
    h = TeamHarness()
    x = setup(h)
    gid = make_goal(h, x, status="in_review")
    assert wake(h, gid, "interval") is None
    assert wake(h, gid, "comment") is not None
    gid2 = make_goal(h, x, status="achieved")
    assert wake(h, gid2, "comment") is None


def test_stalls_after_threshold_unchanged_reviews_and_stops_auto_wakes() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).owner_id = x.bob["id"]  # 负责人所有者 ≠ 提出人
    gid = make_goal(h, x)
    report(h, gid, change_to=50)  # 变了 → 计数清零
    report(h, gid)
    report(h, gid)
    queued = wake(h, gid, "interval")
    assert queued
    report(h, gid)  # 第 3 次没变 → 停滞
    with h.ctx.session() as s:
        goal = s.get(tm.TeamGoal, gid)
        assert goal.stalled_at and goal.unchanged_reviews == 3
        assert s.get(tm.TeamRun, queued).status == "cancelled"
        events = [u.event for u in s.scalars(select(tm.TeamGoalUpdate).where(tm.TeamGoalUpdate.kind == "system"))]
        assert events == ["stalled"]
    assert sorted(inbox(h, "goal_stalled")) == sorted([x.alice["id"], x.bob["id"]])
    assert wake(h, gid, "interval") is None and wake(h, gid, "issue_done") is None
    assert wake(h, gid, "comment") is not None  # 人留言照样叫醒（goals.py 会先清停滞）


def test_kr_change_resets_counter_and_decisions_go_to_proposer() -> None:
    h = TeamHarness()
    x = setup(h)
    gid = make_goal(h, x, threshold=2)
    report(h, gid)
    report(h, gid, change_to=60, decisions=["Drop the slow regression?"])
    with h.ctx.session() as s:
        goal = s.get(tm.TeamGoal, gid)
        assert goal.unchanged_reviews == 0 and goal.stalled_at is None and goal.last_review_at
    assert inbox(h, "goal_decision") == [x.alice["id"]]


def test_tick_interval_and_due_soon() -> None:
    h = TeamHarness()
    x = setup(h)
    soon = (date.today() + timedelta(days=2)).isoformat()
    gid = make_goal(h, x, interval=3600, due=soon)
    h.ctx.services["goal_reviews"].tick()  # 第一次只排上下次复盘时间
    assert goal_runs(h, gid) == []
    with h.ctx.session() as s:
        s.get(tm.TeamGoal, gid).next_review_at = iso_after(-1)
    h.ctx.services["goal_reviews"].tick()
    assert len(goal_runs(h, gid)) == 1
    assert inbox(h, "goal_due_soon") == [x.alice["id"]]
    # 收件箱视图带上目标标题 / 状态：没有任务的目标通知也能显示它是哪个目标
    with h.ctx.session() as s:
        row = s.scalar(select(tm.TeamInboxItem).where(tm.TeamInboxItem.type == "goal_due_soon"))
        view = item_view(s, row)
        assert (view["goal_id"], view["goal_title"], view["goal_status"]) == (gid, s.get(tm.TeamGoal, gid).title,
                                                                             "active")
        assert view["issue_id"] is None
    h.ctx.services["goal_reviews"].tick()
    assert inbox(h, "goal_due_soon") == [x.alice["id"]]  # 只提醒一次
    # 全部达标就不提醒
    gid2 = make_goal(h, x, interval=None, due=soon)
    with h.ctx.session() as s:
        s.get(tm.TeamGoalKeyResult, f"{gid2}-kr1").current_value = 99
    h.ctx.services["goal_reviews"].tick()
    assert len(inbox(h, "goal_due_soon")) == 1


def test_issue_done_wakes_owner_unless_self_in_goal_run() -> None:
    h = TeamHarness()
    x = setup(h)
    gid = make_goal(h, x)
    issues = h.ctx.services["issues"]
    rid = wake(h, gid, "created")
    with h.ctx.session() as s:  # 负责人在本目标的复盘里自己标的 → 不叫醒自己
        issues.update_issue(s, h.ctx, "tis", actor_type="employee", actor_id=x.emp, fields={"status": "blocked", "unblock": {
                                "owner_type": "member", "owner_id": x.alice["id"], "ask": "share the spec"}},
                            run_id=rid)
        h.ctx.services["runs"].cancel(s, rid, actor_type="system", actor_id="")
    assert [r.status for r in goal_runs(h, gid)] == ["cancelled"]
    with h.ctx.session() as s:
        issues.update_issue(s, h.ctx, "tis", actor_type="member", actor_id=x.alice["id"], fields={"status": "done"})
    runs = goal_runs(h, gid)
    assert len(runs) == 2 and runs[1].context_json["goal_reasons"] == ["issue_done"]


def test_goal_run_without_report_gets_fallback_report() -> None:
    h = TeamHarness()
    x = setup(h)
    gid = make_goal(h, x)
    rid = wake(h, gid, "interval")
    poll(h)
    node(h, f"runs/{rid}/start", {"node_session_id": "s", "work_dir": "/w"})
    node(h, f"runs/{rid}/complete", {"output": "Reviewed; nothing moved.", "session_id": "sid"})
    with h.ctx.session() as s:
        reports = s.scalars(select(tm.TeamGoalUpdate).where(tm.TeamGoalUpdate.kind == "report")).all()
        assert [r.content for r in reports] == ["Reviewed; nothing moved."] and reports[0].run_id == rid
        assert s.get(tm.TeamGoal, gid).unchanged_reviews == 1
    # 下一次目标运行续接同一个会话
    rid2 = wake(h, gid, "interval")
    payload = [c["run"] for c in poll(h) if c["type"] == "run"][0]
    assert payload["run_id"] == rid2 and payload["resume"]["session_id"] == "sid"


def test_issue_runs_carry_goal_context() -> None:
    h = TeamHarness()
    x = setup(h)
    gid = make_goal(h, x)
    with h.ctx.session() as s:
        result = h.ctx.services["runs"].enqueue(s, employee_id=x.emp, trigger_source="assign", issue_id="tis")
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, result["run_id"])
        assert run.goal_id == gid
        prompt = h.ctx.services["prompts"].build(s, run)["prompt"]
    assert "[Goal context]" in prompt and "Sign off module A" in prompt and "coverage: current 40 %" in prompt


def test_one_unmet_key_result_stuck_stalls_even_if_another_moves() -> None:
    h = TeamHarness()
    x = setup(h)
    gid = make_goal(h, x)
    with h.ctx.session() as s:
        s.add(tm.TeamGoalKeyResult(id=f"{gid}-kr2", goal_id=gid, space_id="tsp", name="sign-off items",
                                   comparator="gte", target_value=1, current_value=0, start_value=0, unit="",
                                   created_at=iso(), updated_at=iso()))
    report(h, gid, change_to=60)
    report(h, gid, change_to=70)
    with h.ctx.session() as s:
        assert s.get(tm.TeamGoal, gid).stalled_at is None
    report(h, gid, change_to=96)  # 覆盖率达标了，但签核项连续 3 次没动
    with h.ctx.session() as s:
        goal = s.get(tm.TeamGoal, gid)
        assert goal.stalled_at and s.get(tm.TeamGoalKeyResult, f"{gid}-kr2").unchanged_reviews == 3
        update = s.scalars(select(tm.TeamGoalUpdate).where(tm.TeamGoalUpdate.event == "stalled")).one()
        assert '"sign-off items"' in update.content and "coverage" not in update.content


def test_several_reports_in_one_run_count_as_one_review() -> None:
    h = TeamHarness()
    x = setup(h)
    gid = make_goal(h, x)
    for _ in range(3):
        report(h, gid, run_id="trn_same")
    with h.ctx.session() as s:
        assert s.get(tm.TeamGoal, gid).unchanged_reviews == 1 and s.get(tm.TeamGoal, gid).stalled_at is None
    report(h, gid, run_id="trn_next")
    report(h, gid, run_id="trn_third")
    with h.ctx.session() as s:
        assert s.get(tm.TeamGoal, gid).stalled_at  # 三次不同的复盘


def test_reports_from_start_wakes_do_not_count_towards_stall() -> None:
    h = TeamHarness()
    x = setup(h)
    gid = make_goal(h, x, threshold=2)
    for reason in ("created", "plan_confirmed", "resumed", "contract_changed"):  # 重新起步的那一轮：显示但不计数
        report(h, gid, run_id=goal_run(h, gid, reason))
    report(h, gid, run_id=goal_run(h, gid, "plan_confirmed", "resumed"))
    with h.ctx.session() as s:
        goal = s.get(tm.TeamGoal, gid)
        assert goal.unchanged_reviews == 0 and goal.stalled_at is None and goal.last_review_at
    report(h, gid, run_id=goal_run(h, gid, "plan_confirmed"), change_to=50)  # 开工那轮里动了，照样清零
    report(h, gid, run_id=goal_run(h, gid, "resumed", "comment"))  # 并进了人的留言：算
    with h.ctx.session() as s:
        assert s.get(tm.TeamGoal, gid).unchanged_reviews == 1
    report(h, gid)  # 不带运行（任务运行里写的、兜底补的）照旧算
    with h.ctx.session() as s:
        assert s.get(tm.TeamGoal, gid).stalled_at


def test_cancel_delete_cancel_queued_goal_runs_and_due_change_rearms_reminder() -> None:
    h = TeamHarness()
    x = setup(h)
    api = lambda method, path, **kw: h.client.request(  # noqa: E731
        method, f"/team/v1{path}", headers=x.alice["headers"], **kw)
    cancelled, deleted = make_goal(h, x), make_goal(h, x)
    queued = {gid: wake(h, gid, "interval") for gid in (cancelled, deleted)}
    assert all(queued.values())
    assert api("POST", f"/goals/{cancelled}/cancel").status_code == 200
    assert api("DELETE", f"/goals/{deleted}").status_code == 200
    with h.ctx.session() as s:
        assert [s.get(tm.TeamRun, rid).status for rid in queued.values()] == ["cancelled", "cancelled"]
    # 改截止日期后，到期提醒重新生效
    soon = (date.today() + timedelta(days=2)).isoformat()
    gid = make_goal(h, x, interval=None, due=soon)
    h.ctx.services["goal_reviews"].tick()
    with h.ctx.session() as s:
        assert s.get(tm.TeamGoal, gid).due_reminded_at
    later = (date.today() + timedelta(days=30)).isoformat()
    assert api("PATCH", f"/goals/{gid}", json={"due_date": later}).status_code == 200
    with h.ctx.session() as s:
        assert s.get(tm.TeamGoal, gid).due_reminded_at is None
