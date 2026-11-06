"""目标闭环（ADR-0032）：平台一轮一轮推，人只在开头确认判据、结尾验收、碰到硬边界时出现。

一轮（``team_goal_iterations``）：

1. 开轮：running 的目标没有进行中的一轮、到了 ``next_iteration_at``（或来过事件）→ 给负责人入队一次 ``kind="goal"`` 运行。
   drafting 的目标只在来过事件时开一轮起草判据。
2. ``running``：等这次运行结束；重试沿 ``retry_of_run_id`` 往下跟。环境类失败（节点掉线、额度……）这一轮作废、退避后重开，
   不算无进展。
3. ``work``：等目标下其它排队 / 在跑的运行（负责人派出的任务）清空。
4. ``verifying``：有命令检查就请平台跑（goal_checks.py），跑完清掉 ``checks_requested_at``。
5. 结算：通过数超过历史最好、或任一指标更接近目标 = 进展（没有命令检查的看本轮完成的里程碑）；之前过的这轮没过 = 回退，
   写进账本；命令检查全过 → verified。换路阶梯：连续 ``stall_threshold`` 轮无进展升一级（1 反思、2 第二意见、3 收窄找人），
   有进展回 0。下一轮：有进展或来过事件立即开，否则按 :data:`BACKOFF` 退避。

事件（任务状态、留言、子目标、合并、决策被回答……）只经 :meth:`GoalEngine.mark_event` 记下原因、把下一轮拉到现在，
一轮里来再多事件也只开一轮。另外：截止日暂停、每日摘要、额度预警。
"""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    TeamContext,
    can_invoke_employee,
    display_name,
    iso,
    iso_after,
    parse_iso,
    now_dt,
)

log = logging.getLogger("awb.cp.team.goal_engine")

#: 空转退避（秒），按 ``idle_level`` 取；有事件清零
BACKOFF = (0, 60, 300, 1800, 7200, 21600)
#: ponytail: 每个目标每小时最多自动开这么多轮（事件风暴兜底）；人发起的不受限
AUTO_STARTS_PER_HOUR = 6
DIGEST_SECONDS = 86400
FALLBACK_MAX = 8000
LADDER_TEXT = {1: "reflect", 2: "second opinion", 3: "narrow down and hand to a human"}

REASON_TEXT = {
    "created": "The goal was just created and handed to you.",
    "verifier_confirmed": "The proposer confirmed the verifier. Start working.",
    "comment": "A human left a message on the goal.",
    "reopened": "The goal was sent back from review: it is not achieved yet.",
    "resumed": "A human resumed the goal after it was paused (or answered your question).",
    "contract_changed": "A human changed the goal's contract.",
    "decision_answered": "A human answered one of your open decisions.",
    "issue_in_review": "An issue under this goal was delivered and waits for your acceptance.",
    "issue_done": "An issue under this goal was completed.",
    "issue_blocked": "An issue under this goal is blocked.",
    "issue_failed": "A run on an issue under this goal failed for good.",
    "sub_goal": "One of this goal's sub-goals changed state.",
    "merged": "The platform merged a merge request you opened.",
    "merge_rejected": "The proposer rejected a merge request you opened.",
    "merge_failed": "The platform could not merge a merge request.",
    "merge_gate_failed": "A merge request did not pass the merge gate: some checks got worse on its branch.",
    "checks": "The platform ran the checks.",
}


# ---------------------------------------------------------------------------
# 负责人
# ---------------------------------------------------------------------------


def owner_target(session: Session, goal: tm.TeamGoal) -> tuple[str, bool, str | None] | None:
    """负责人落到哪名数字员工：(employee_id, 是不是小队 leader, squad_id)。"""
    if goal.owner_type == ACTOR_EMPLOYEE:
        return goal.owner_id, False, None
    if goal.owner_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, goal.owner_id)
        if squad is not None and not squad.archived_at:
            return squad.leader_id, True, squad.id
    return None


def owner_name(session: Session, goal: tm.TeamGoal) -> str:
    if goal.owner_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, goal.owner_id)
        return squad.name if squad else ""
    return display_name(session, goal.owner_id)


def owner_owners(session: Session, goal: tm.TeamGoal) -> list[str]:
    """负责人（数字员工 / 小队 leader）的所有者：暂停时一并通知。"""
    target = owner_target(session, goal)
    emp = session.get(tm.TeamEmployee, target[0]) if target else None
    return [emp.owner_id] if emp is not None and emp.owner_id else []


def _consultant(session: Session, goal: tm.TeamGoal) -> str | None:
    """阶梯第 2 级的顾问：目标上指定的，否则同空间、提出人调得动、引擎和负责人不同的一名数字员工。"""
    target = owner_target(session, goal)
    owner = session.get(tm.TeamEmployee, target[0]) if target else None
    candidates: list[tm.TeamEmployee] = []
    if goal.consultant_id:
        emp = session.get(tm.TeamEmployee, goal.consultant_id)
        if emp is not None:
            candidates.append(emp)
    candidates += list(session.scalars(select(tm.TeamEmployee).where(
        tm.TeamEmployee.space_id == goal.space_id, tm.TeamEmployee.archived_at.is_(None))
        .order_by(tm.TeamEmployee.created_at)))
    for emp in candidates:
        if emp.archived_at or (owner is not None and emp.user_id == owner.user_id):
            continue
        if emp.user_id != goal.consultant_id and owner is not None and emp.engine == owner.engine:
            continue
        if can_invoke_employee(session, emp, actor_type=ACTOR_SYSTEM, actor_id="", originator_user_id=goal.proposer_id):
            return emp.user_id
    return None


# ---------------------------------------------------------------------------
# 读：现在在等什么
# ---------------------------------------------------------------------------


def latest_iteration(session: Session, goal_id: str) -> tm.TeamGoalIteration | None:
    I = tm.TeamGoalIteration
    return session.scalar(select(I).where(I.goal_id == goal_id).order_by(I.seq.desc()).limit(1))


def open_iteration(session: Session, goal_id: str) -> tm.TeamGoalIteration | None:
    it = latest_iteration(session, goal_id)
    return it if it is not None and it.phase not in ("done", "abandoned") else None


def _follow(session: Session, run_id: str | None) -> tm.TeamRun | None:
    """这一轮的运行；失败自动重试了就跟到最新那次。"""
    run = session.get(tm.TeamRun, run_id) if run_id else None
    while run is not None:
        nxt = session.scalar(select(tm.TeamRun).where(tm.TeamRun.retry_of_run_id == run.id)
                             .order_by(tm.TeamRun.created_at.desc()).limit(1))
        if nxt is None:
            return run
        run = nxt
    return None


def _outstanding(session: Session, goal: tm.TeamGoal, exclude: str | None) -> int:
    from awb_cp.team.runs import ACTIVE, PENDING

    return int(session.scalar(select(func.count()).select_from(tm.TeamRun).where(
        tm.TeamRun.goal_id == goal.id, tm.TeamRun.status.in_((*PENDING, *ACTIVE)),
        tm.TeamRun.id != (exclude or ""))) or 0)


def wait_state(session: Session, goal: tm.TeamGoal) -> dict[str, Any] | None:
    """目标现在在干什么 / 等什么（详情页那一行）。"""
    if goal.status in ("achieved", "cancelled"):
        return None
    if goal.paused_at:
        return {"kind": "paused", "reason": goal.pause_reason}
    if goal.status == "verified":
        return {"kind": "accept"}
    it = open_iteration(session, goal.id)
    if it is None:
        if goal.status == "drafting":
            return {"kind": "confirm"}
        due = parse_iso(goal.next_iteration_at)
        if goal.pending_reasons_json or due is None or due <= now_dt():
            return {"kind": "starting"}
        return {"kind": "backoff", "until": goal.next_iteration_at, "idle_level": int(goal.idle_level or 0)}
    base = {"iteration": int(it.seq), "role": it.role}
    if it.phase == "running":
        run = _follow(session, it.run_id)
        if run is not None and run.status == "deferred" and run.failure_reason is None and run.fire_at:
            return {**base, "kind": "quota", "until": run.fire_at}
        return {**base, "kind": "iterating", "run_id": run.id if run else None, "run_status": run.status if run else None}
    if it.phase == "work":
        return {**base, "kind": "work", "runs": _outstanding(session, goal, it.run_id)}
    return {**base, "kind": "verifying"}


# ---------------------------------------------------------------------------
# 引擎
# ---------------------------------------------------------------------------


class GoalEngine:
    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx

    # ---------------- 事件 ----------------

    def mark_event(self, session: Session, goal: tm.TeamGoal, reason: str) -> None:
        from awb_cp.team import goals as g

        if goal.status not in g.OPEN:
            return
        prev = g._snapshot(goal)  # noqa: SLF001
        values: dict[str, Any] = {
            "pending_reasons_json": list(dict.fromkeys([*(goal.pending_reasons_json or []), reason])),
            "idle_level": 0, "next_iteration_at": None}
        if reason in g.HUMAN_REASONS:
            values.update({"ladder_level": 0, "no_progress": 0})
        g._save(session, self.ctx, goal, prev, g._assign(goal, values),  # noqa: SLF001
                actor_type=ACTOR_SYSTEM, actor_id="")

    # ---------------- 后台 ----------------

    def tick(self) -> None:
        from awb_cp.team import goals as g

        with self.ctx.session() as session:
            ids = list(session.scalars(select(tm.TeamGoal.id).where(tm.TeamGoal.status.in_(g.OPEN))))
        for goal_id in ids:
            try:
                with self.ctx.session() as session:
                    goal = session.get(tm.TeamGoal, goal_id)
                    if goal is not None and goal.status in g.OPEN:
                        self.step(session, goal)
            except Exception:  # noqa: BLE001 - 一个目标出错不能拖垮别的
                log.exception("goal %s step failed", goal_id)
        try:
            with self.ctx.session() as session:
                self.housekeeping(session)
        except Exception:  # noqa: BLE001
            log.exception("goal housekeeping failed")

    def step(self, session: Session, goal: tm.TeamGoal) -> None:
        """推一个目标往前走一步（可重入：每次 tick 都调，没事可做就什么都不动）。"""
        it = open_iteration(session, goal.id)
        if it is not None:
            self._advance(session, goal, it)
            return
        if goal.paused_at:
            return
        reasons = list(goal.pending_reasons_json or [])
        if goal.status == "drafting":
            if reasons:
                self._start(session, goal, "draft", reasons)
            return
        due = parse_iso(goal.next_iteration_at)
        if not reasons and due is not None and due > now_dt():
            return
        from awb_cp.team.goals import HUMAN_REASONS

        if not any(r in HUMAN_REASONS for r in reasons):
            recent = session.scalar(select(func.count()).select_from(tm.TeamGoalIteration).where(
                tm.TeamGoalIteration.goal_id == goal.id, tm.TeamGoalIteration.started_at >= iso_after(-3600)))
            if (recent or 0) >= AUTO_STARTS_PER_HOUR:
                goal.next_iteration_at = iso_after(BACKOFF[2])
                return
        level = int(goal.ladder_level or 0)
        role = "work"
        if level >= 3:
            role = "escalate"
        elif level == 2 and not self._consulted(session, goal):
            role = "consult"
        self._start(session, goal, role, reasons or ["backoff" if due is not None else "started"])

    def _consulted(self, session: Session, goal: tm.TeamGoal) -> bool:
        """这一级（第 2 级）已经请过顾问了：最近一次 consult 轮之后没有更低级的轮。"""
        I = tm.TeamGoalIteration
        last = session.scalar(select(I).where(I.goal_id == goal.id, I.role == "consult").order_by(I.seq.desc()).limit(1))
        if last is None:
            return False
        lower = session.scalar(select(func.count()).select_from(I).where(
            I.goal_id == goal.id, I.seq > last.seq, I.ladder_level < 2))
        return not lower

    def _start(self, session: Session, goal: tm.TeamGoal, role: str, reasons: list[str]) -> None:
        from awb_cp.team.core import new_id

        employee_id: str | None
        is_leader, squad_id = False, None
        if role == "consult":
            employee_id = _consultant(session, goal)
            if employee_id is None:  # 没有能请的顾问：直接到第 3 级
                goal.ladder_level, goal.no_progress = 3, 0
                self._ladder_note(session, goal, 3, "no consultant available")
                role = "escalate"
        if role != "consult":
            target = owner_target(session, goal)
            if target is None:
                log.info("goal %s has no owner to run", goal.id)
                goal.next_iteration_at = iso_after(BACKOFF[-1])
                return
            employee_id, is_leader, squad_id = target
        employee = session.get(tm.TeamEmployee, employee_id)
        if employee is None or not can_invoke_employee(session, employee, actor_type=ACTOR_SYSTEM, actor_id="",
                                                       originator_user_id=goal.proposer_id):
            log.info("goal %s: %s cannot be run", goal.id, employee_id)
            goal.next_iteration_at = iso_after(BACKOFF[-1])
            return
        seq = int(session.scalar(select(func.max(tm.TeamGoalIteration.seq))
                                 .where(tm.TeamGoalIteration.goal_id == goal.id)) or 0) + 1
        it = tm.TeamGoalIteration(
            id=new_id("tgit"), goal_id=goal.id, space_id=goal.space_id, seq=seq, role=role, reasons_json=reasons,
            phase="running", ladder_level=int(goal.ladder_level or 0), regressed_json=[], ledger_missing=False,
            tokens=0, started_at=iso())
        session.add(it)
        session.flush()
        note = "\n".join(REASON_TEXT.get(r, r) for r in reasons)
        result = self.ctx.services["runs"].enqueue(
            session, employee_id=employee_id, kind="goal", trigger_source="goal", goal_id=goal.id, handoff_note=note,
            context={"goal_reasons": reasons, "goal_role": role, "goal_iteration_id": it.id,
                     "trigger_summary": f"goal: {goal.title}"[:200]},
            is_leader=is_leader, squad_id=squad_id, originator_user_id=goal.proposer_id)
        it.run_id = result.get("run_id")
        if not it.run_id:
            it.phase, it.finished_at = "abandoned", iso()
            goal.next_iteration_at = iso_after(BACKOFF[3])
        goal.pending_reasons_json = []
        self._publish(session, goal, it)

    def _publish(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration) -> None:
        from awb_cp.team.core import publish
        from awb_cp.team.goals import iteration_view

        publish(session, "goal_iteration:updated", {"goal_id": goal.id, "iteration": iteration_view(it),
                                                    "wait": wait_state(session, goal)}, space_id=goal.space_id)

    # ---------------- 一轮往下走 ----------------

    def _advance(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration) -> None:
        from awb_cp.team import goals as g
        from awb_cp.team.runs import ENV_FAILURES, TERMINAL

        if it.phase == "running":
            run = _follow(session, it.run_id)
            if run is None:
                self._abandon(session, goal, it)
                return
            if run.status not in TERMINAL:
                return
            if run.status == "cancelled" or (run.status == "failed" and (run.failure_reason or "") in ENV_FAILURES):
                self._abandon(session, goal, it)
                return
            if it.role in ("draft", "consult"):
                self._finish(session, goal, it, run, counted=False)
                return
            if it.role == "escalate":
                self._finish(session, goal, it, run, counted=False)
                if not goal.paused_at:
                    output = (run.result_output or "").strip()[:4000]
                    g.pause_goal(session, self.ctx, goal, "escalated",
                                 {"summary": output or "The escalation ladder is exhausted.", "run_id": run.id})
                return
            it.phase = "work"
        if it.phase == "work":
            if _outstanding(session, goal, it.run_id):
                return
            if goal.paused_at:
                return
            if g.request_checks(session, self.ctx, goal, "iteration", actor_type=ACTOR_SYSTEM, actor_id=""):
                it.phase = "verifying"
                self._publish(session, goal, it)
                return
            self._settle(session, goal, it)
            return
        if it.phase == "verifying" and not goal.checks_requested_at:
            self._settle(session, goal, it)

    def _abandon(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration) -> None:
        """运行没跑成（环境问题、被取消）：这一轮作废，不算无进展，退避后重开。"""
        it.phase, it.finished_at = "abandoned", iso()
        goal.idle_level = min(int(goal.idle_level or 0) + 1, len(BACKOFF) - 1)
        goal.next_iteration_at = iso_after(BACKOFF[goal.idle_level])
        self._publish(session, goal, it)

    def _finish(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration, run: tm.TeamRun | None, *,
                counted: bool) -> None:
        """收尾一轮：没写账本就用最终输出补一条尝试记录、记 token、排下一轮。"""
        from awb_cp.team.goals import add_ledger
        from awb_cp.team.usage import TOKEN_FIELDS, totals

        if run is not None:
            wrote = session.scalar(select(func.count()).select_from(tm.TeamGoalLedgerEntry).where(
                tm.TeamGoalLedgerEntry.goal_id == goal.id, tm.TeamGoalLedgerEntry.author_id == run.employee_id,
                tm.TeamGoalLedgerEntry.created_at >= it.started_at)) or session.scalar(
                select(func.count()).select_from(tm.TeamGoalLedgerEntry).where(
                    tm.TeamGoalLedgerEntry.goal_id == goal.id, tm.TeamGoalLedgerEntry.iteration_id == it.id))
            if not wrote and it.role == "work":
                output = (run.result_output or "").strip()
                if run.status == "failed":
                    output = f"The run failed ({run.failure_reason or 'unknown'}): {(run.error or '').strip()}\n{output}"
                add_ledger(session, goal, "attempt", author_type=ACTOR_EMPLOYEE, author_id=run.employee_id,
                           iteration_id=it.id, title=(output.splitlines() or ["(no report)"])[0][:200],
                           detail=output[:FALLBACK_MAX], status="partial")
                it.ledger_missing = True
            runs = list(session.scalars(select(tm.TeamRun).where(tm.TeamRun.goal_id == goal.id,
                                                                tm.TeamRun.created_at >= it.started_at)))
            it.tokens = sum(int(totals(runs).get(f) or 0) for f in TOKEN_FIELDS)
        it.phase, it.finished_at = "done", iso()
        if not counted:  # 起草等人确认；第二意见写完立刻让负责人接着干
            goal.next_iteration_at = iso() if goal.pending_reasons_json or it.role == "consult" else None
        self._publish(session, goal, it)

    def _settle(self, session: Session, goal: tm.TeamGoal, it: tm.TeamGoalIteration) -> None:
        from awb_cp.team import goals as g

        checks = g.checks_of(session, [goal.id])[goal.id]
        command = [c for c in checks if c.kind == "command"]
        R = tm.TeamGoalCheckResult
        progress = False
        regressed: list[str] = []
        if command:
            mine = {r.check_id: r for r in session.scalars(select(R).where(R.iteration_id == it.id))}
            passed = sum(1 for c in command if c.state == "passed")
            it.passed, it.total = passed, len(command)
            if passed > int(goal.best_passed or 0):
                progress, goal.best_passed = True, passed
            for c in command:
                if c.metric_json and g.metric_better(c.metric_value, c.best_metric, c.metric_json):
                    if c.best_metric is not None:
                        progress = True
                    c.best_metric = c.metric_value
                prev = session.scalar(select(R).where(R.check_id == c.id, R.purpose != "merge",
                                                      R.id != (mine[c.id].id if c.id in mine else ""))
                                      .order_by(R.created_at.desc()).limit(1))
                if prev is not None and prev.state == "passed" and c.state != "passed":
                    regressed.append(c.name)
        else:
            done = session.scalar(select(func.count()).select_from(tm.TeamGoalLedgerEntry).where(
                tm.TeamGoalLedgerEntry.goal_id == goal.id, tm.TeamGoalLedgerEntry.kind == "milestone",
                tm.TeamGoalLedgerEntry.status == "done", tm.TeamGoalLedgerEntry.updated_at >= it.started_at))
            progress = bool(done)
        run = _follow(session, it.run_id)
        if regressed:
            g.add_ledger(session, goal, "attempt", author_type=ACTOR_SYSTEM, author_id="", iteration_id=it.id,
                         title="Checks got worse: " + ", ".join(regressed), status="regressed",
                         detail="These checks passed before and fail now. Find what broke them first.")
        it.progress, it.regressed_json = progress, regressed
        self._finish(session, goal, it, run, counted=True)
        if it.ledger_missing:
            progress = it.progress = False
        if command and all(c.state == "passed" for c in command):
            self._verified(session, goal)
            return
        # 换路阶梯
        climbed = False
        if progress:
            goal.ladder_level, goal.no_progress = 0, 0
        else:
            goal.no_progress = int(goal.no_progress or 0) + 1
            if goal.no_progress >= max(1, int(goal.stall_threshold or 3)) and int(goal.ladder_level or 0) < 3:
                goal.ladder_level, goal.no_progress, climbed = int(goal.ladder_level or 0) + 1, 0, True
                self._ladder_note(session, goal, goal.ladder_level, "")
        # 下一轮：有进展、来过事件、刚升一级（要换思路）立即开；同一级里没进展就退避
        if progress or climbed or goal.pending_reasons_json:
            goal.idle_level, goal.next_iteration_at = 0, iso()
        else:
            goal.idle_level = min(int(goal.idle_level or 0) + 1, len(BACKOFF) - 1)
            goal.next_iteration_at = iso_after(BACKOFF[goal.idle_level])
        g._save(session, self.ctx, goal, {}, {"iteration"}, actor_type=ACTOR_SYSTEM, actor_id="")  # noqa: SLF001

    def _ladder_note(self, session: Session, goal: tm.TeamGoal, level: int, why: str) -> None:
        from awb_cp.team.goals import add_timeline

        text = f"No progress for {int(goal.stall_threshold or 3)} iterations: escalation level {level} " \
               f"({LADDER_TEXT.get(level, '')})" + (f"; {why}" if why else "") + "."
        add_timeline(session, goal, kind="system", author_type=ACTOR_SYSTEM, author_id="", event="ladder",
                     content=text)

    def _verified(self, session: Session, goal: tm.TeamGoal) -> None:
        from awb_cp.team import goals as g

        if goal.status != "running":
            return
        g.transition(session, self.ctx, goal, "verified", allowed=("running",), event="verified",
                     content="Every command check passed.", actor_type=ACTOR_SYSTEM, actor_id="", verified_at=iso(),
                     next_iteration_at=None, idle_level=0, ladder_level=0, no_progress=0)

    # ---------------- 订阅 ----------------

    def on_run_status_changed(self, session: Session, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
        from awb_cp.team.goals import enforce_after_run
        from awb_cp.team.runs import will_retry

        if prev_status == run.status or run.status not in ("completed", "failed", "cancelled"):
            return
        if run.goal_id:
            enforce_after_run(session, self.ctx, run)
        if run.status == "failed" and run.issue_id and run.kind != "goal" and not will_retry(run):
            issue = session.get(tm.TeamIssue, run.issue_id)
            goal = session.get(tm.TeamGoal, issue.goal_id) if issue is not None and issue.goal_id else None
            if goal is not None:
                self.mark_event(session, goal, "issue_failed")

    def on_issue_updated(self, session: Session, issue: tm.TeamIssue, prev: dict[str, Any], changes: set[str],
                         actor_type: str = "", actor_id: str = "", run_id: str | None = None, **_: Any) -> None:
        from awb_cp.team.statuses import effective_status

        if "status" not in changes or not issue.goal_id:
            return
        goal = session.get(tm.TeamGoal, issue.goal_id)
        if goal is None:
            return
        if run_id:  # 负责人在本目标的轮里自己改的，不再叫醒自己
            run = session.get(tm.TeamRun, run_id)
            if run is not None and run.kind == "goal" and run.goal_id == goal.id:
                return
        reason = {"in_review": "issue_in_review", "done": "issue_done", "blocked": "issue_blocked"}.get(
            effective_status(session, issue.space_id, issue.status))
        if reason:
            self.mark_event(session, goal, reason)

    def on_goal_updated(self, session: Session, goal: tm.TeamGoal, prev: dict[str, Any], changes: set[str],
                        **_: Any) -> None:
        from awb_cp.team import goals as g

        if "status" not in changes:
            return
        parent = session.get(tm.TeamGoal, goal.parent_id) if goal.parent_id else None
        if goal.status == "verified":
            if parent is not None:  # 子目标交给上级负责人验收，不推人
                self.mark_event(session, parent, "sub_goal")
            elif goal.auto_achieve:
                g.transition(session, self.ctx, goal, "achieved", allowed=("verified",), event="achieved",
                             content="Every check passed; achieved automatically.", actor_type=ACTOR_SYSTEM,
                             actor_id="", achieved_at=iso())
                self._notify(session, goal, [goal.proposer_id], type="goal_achieved", severity="info",
                             title=f"Goal \"{goal.title}\" was achieved", body="Every check passed.")
            else:
                self._notify(session, goal, [goal.proposer_id], type="goal_verified", severity="action_required",
                             title=f"Goal \"{goal.title}\" passed its verifier",
                             body="Every command check passed. Look at the result and accept it, or send it back.")
        elif goal.status in ("achieved", "cancelled") and parent is not None:
            self.mark_event(session, parent, "sub_goal")

    def _notify(self, session: Session, goal: tm.TeamGoal, recipients: list[str], **kw: Any) -> None:
        inbox = self.ctx.services.get("inbox")
        if inbox is None:
            return
        details = {"goal_id": goal.id, **kw.pop("details", {})}
        for user_id in dict.fromkeys(r for r in recipients if r):
            inbox.notify(session, space_id=goal.space_id, recipient_id=user_id, details=details, **kw)

    # ---------------- 截止日、每日摘要、额度预警 ----------------

    def housekeeping(self, session: Session) -> None:
        from awb_cp.team import goals as g

        now = now_dt()
        for goal in session.scalars(select(tm.TeamGoal).where(tm.TeamGoal.status.in_(g.OPEN),
                                                              tm.TeamGoal.paused_at.is_(None),
                                                              tm.TeamGoal.due_date.is_not(None))).all():
            if g.overdue(goal):
                g.pause_goal(session, self.ctx, goal, "deadline", {"due_date": goal.due_date})
        cutoff = iso_after(-DIGEST_SECONDS)
        for goal in session.scalars(select(tm.TeamGoal).where(
                tm.TeamGoal.status.in_(g.OPEN), tm.TeamGoal.parent_id.is_(None),
                func.coalesce(tm.TeamGoal.last_digest_at, tm.TeamGoal.created_at) <= cutoff)).all():
            self._digest(session, goal)
        for goal in session.scalars(select(tm.TeamGoal).where(
                tm.TeamGoal.status.in_(g.OPEN), tm.TeamGoal.token_budget.is_not(None),
                tm.TeamGoal.budget_warned_at.is_(None), tm.TeamGoal.paused_at.is_(None))).all():
            usage = g.goal_usage(session, goal)
            at = parse_iso(usage["projected_exhaust_at"])
            if at is None:
                continue
            due = None
            if goal.due_date:
                try:
                    from datetime import date

                    due = date.fromisoformat(goal.due_date)
                except ValueError:
                    due = None
            soon = (at - now).total_seconds() < 86400 or (due is not None and at.date() < due)
            if soon:
                goal.budget_warned_at = iso()
                self._notify(session, goal, [goal.proposer_id], type="goal_budget_warning", severity="attention",
                             title=f"Goal \"{goal.title}\" will run out of budget",
                             body=f"At the last 24 hours' pace ({usage['burn_per_day']} tokens/day) the budget runs "
                                  f"out around {usage['projected_exhaust_at']}.")

    def _digest(self, session: Session, goal: tm.TeamGoal) -> None:
        from awb_cp.team import goals as g

        since = goal.last_digest_at or goal.created_at
        goal.last_digest_at = iso()
        I = tm.TeamGoalIteration
        its = list(session.scalars(select(I).where(I.goal_id == goal.id, I.started_at >= since).order_by(I.seq)))
        if not its:
            return
        checks = g.verifier_summary(g.checks_of(session, [goal.id])[goal.id])
        first = next((i.passed for i in its if i.passed is not None), None)
        done = list(session.scalars(select(tm.TeamGoalLedgerEntry).where(
            tm.TeamGoalLedgerEntry.goal_id == goal.id, tm.TeamGoalLedgerEntry.kind == "milestone",
            tm.TeamGoalLedgerEntry.status == "done", tm.TeamGoalLedgerEntry.updated_at >= since)))
        open_decisions = list(session.scalars(select(tm.TeamGoalLedgerEntry).where(
            tm.TeamGoalLedgerEntry.goal_id == goal.id, tm.TeamGoalLedgerEntry.kind == "decision",
            tm.TeamGoalLedgerEntry.status == "open")))
        usage = g.goal_usage(session, goal)
        lines = [f"{len(its)} iterations; checks passing: {checks['passed']}/{checks['total']}"
                 + (f" (was {first})" if first is not None and first != checks["passed"] else "")]
        if done:
            lines.append("Milestones done: " + "; ".join(m.title for m in done))
        if open_decisions:
            lines.append("Open decisions (work goes on with the defaults): "
                         + "; ".join(f"{d.title} → {d.default_choice}" for d in open_decisions))
        if usage["budget"]:
            lines.append(f"Budget: {usage['budget']['used']} of {usage['budget']['limit']} tokens"
                         + (f", runs out around {usage['projected_exhaust_at']}" if usage["projected_exhaust_at"] else ""))
        self._notify(session, goal, [goal.proposer_id], type="goal_digest", severity="info",
                     title=f"Goal \"{goal.title}\": daily progress", body="\n".join(lines))


# ---------------------------------------------------------------------------
# 说明与上下文
# ---------------------------------------------------------------------------


GOAL_WORKFLOW = (
    "**This run is one iteration of a goal you own, not a single issue.** The platform drives the goal in a loop: "
    "every iteration you take the next step, the platform waits for the work you started, runs the goal's checks "
    "(the verifier) and starts the next iteration. The goal is done when every check passes — not when you say so.\n\n"
    "- Read the work ledger below first. It is your memory: do not repeat attempts that already failed.\n"
    "- Take one meaningful step: do it yourself, or create issues for others (they are attached to the goal), or "
    "split a sub-goal with `goal_create`. Pick the project for each issue yourself; a goal can span projects.\n"
    "- **You accept the issues under this goal.** When one is `in_review`, check the delivery: if it is good, set it "
    "to `done`; if not, comment what is missing and set it back to `in_progress`. Issues a human created stay for "
    "the human.\n"
    "- Sub-goals whose checks all passed wait for you: accept or send back with `goal_accept_sub`.\n"
    "- Never change the files the checks read, or the goal's protected files. The platform pauses the goal if you do.\n"
    "- Do not wait for humans. When something needs a human choice, record it in `goal_ledger_update` as a decision "
    "with your default, and go on with the default. Only for something you cannot undo, or outside the goal's scope "
    "or constraints, call `goal_question_ask` and end the run.\n"
    "- Never merge into or push to a project's default branch yourself. When a branch is ready, call "
    "`merge_request_create`; the platform checks and merges it.\n\n"
)

GOAL_OUTPUT = (
    "## Output\n\n"
    "⚠️ **Every iteration MUST end with one `goal_ledger_update`**: the milestones you moved, what you tried and how "
    "it went (result: worked / failed / partial), facts worth remembering, and open decisions with defaults. "
    "An iteration without it counts as no progress. While the goal is `drafting`, propose the verifier with "
    "`goal_verifier_propose` instead.\n\n"
)


def contract_lines(session: Session, goal: tm.TeamGoal) -> str:
    """委托单给数字员工看的那几行（目标运行和目标下的每次运行都带）。"""
    from awb_cp.team.goals import checks_of, effective_budget, goal_chain, project_names, protected_patterns

    chain = goal_chain(session, goal)
    out = [f"Contract v{int(goal.contract_version or 1)}:"]
    if (goal.scope or "").strip() or goal.scope_project_ids_json:
        names = project_names(session, list(goal.scope_project_ids_json or []))
        projects = ", ".join(names.get(p, p) for p in goal.scope_project_ids_json or [])
        out.append("- Scope: " + " ".join(x for x in ((goal.scope or "").strip(),
                                                     f"(projects: {projects})" if projects else "") if x))
    protected = protected_patterns(session, goal)
    if protected:
        out.append("- Protected files (enforced; changing them pauses the goal): " + ", ".join(protected))
    if (goal.constraints or "").strip():
        out.append(f"- Constraints (follow them; the platform cannot check them): {goal.constraints.strip()}")
    hosts = next((g.ssh_hosts_json for g in chain if g.ssh_hosts_json is not None), None)
    if hosts is not None:
        out.append("- SSH hosts allowed (enforced): " + (", ".join(hosts) if hosts else "none"))
    out.append("- Merging into a default branch: use merge_request_create; "
               + ("the proposer approves each one" if goal.merge_policy == "approve"
                  else "the platform runs the checks on your branch and merges it if nothing got worse"))
    budget = effective_budget(session, goal)
    if budget is not None:
        out.append(f"- Token budget: {budget['used']} of {budget['limit']} used (enforced; the goal pauses at the "
                   "limit)")
    if goal.due_date:
        out.append(f"- Due {goal.due_date} (the goal pauses after it)")
    checks = checks_of(session, [goal.id])[goal.id]
    if checks:
        out.append("- Verifier:")
        for c in checks:
            if c.kind == "command":
                metric = c.metric_json
                what = f"`{c.command}` must exit 0" + (
                    f" and print a number matching /{metric['pattern']}/ that is {metric['comparator']} "
                    f"{metric['target']:g}{metric.get('unit') or ''}" if metric else "")
                now = c.state + (f", value {c.metric_value:g}" if c.metric_value is not None else "")
            else:
                what, now = "confirmed by a human at acceptance", c.state
            out.append(f"  - {c.name}: {what}; now {now}")
    if goal.paused_at:
        out.append(f"- PAUSED ({goal.pause_reason}): do not continue the work until a human resumes the goal.")
    return "\n".join(out)


def _ledger_lines(session: Session, goal: tm.TeamGoal) -> str:
    from awb_cp.team.goals import ledger_rows

    out = []
    milestones = ledger_rows(session, goal.id, "milestone")
    if milestones:
        by_parent: dict[str | None, list[tm.TeamGoalLedgerEntry]] = {}
        for m in milestones:
            by_parent.setdefault(m.parent_id, []).append(m)

        def walk(parent: str | None, depth: int) -> None:
            for m in by_parent.get(parent, []):
                out.append(f"{'  ' * depth}- [{m.status}] {m.title} (`{m.id}`)"
                           + (f": {m.detail.strip()[:300]}" if m.detail.strip() else ""))
                walk(m.id, depth + 1)

        out.append("Milestones:")
        walk(None, 0)
    attempts = ledger_rows(session, goal.id, "attempt", limit=15, newest_first=True)
    failed = [a for a in ledger_rows(session, goal.id, "attempt") if a.status in ("failed", "regressed")
              and a not in attempts]
    if attempts or failed:
        out.append("Attempts (newest first):")
        out += [f"- [{a.status}] {a.title}" + (f": {a.detail.strip()[:400]}" if a.detail.strip() else "")
                for a in attempts]
        if failed:
            out.append("Older failed attempts: " + "; ".join(a.title for a in failed[-30:]))
    facts = ledger_rows(session, goal.id, "fact")
    if facts:
        text = "\n".join(f"- {f.title} (`{f.id}`)" for f in facts)
        out.append("Facts:\n" + text[:4000])
    decisions = [d for d in ledger_rows(session, goal.id, "decision") if d.status == "open" or d.answer]
    answered = [d for d in decisions if d.answer][-10:]
    pending = [d for d in decisions if d.status == "open"]
    if answered:
        out.append("Decisions answered by humans (follow them):\n"
                   + "\n".join(f"- {d.title} → {d.answer}" for d in answered))
    if pending:
        out.append("Open decisions (you are following the default):\n"
                   + "\n".join(f"- {d.title} → default: {d.default_choice}" for d in pending))
    consult = ledger_rows(session, goal.id, "consult", limit=1, newest_first=True)
    if consult:
        out.append(f"Latest second opinion ({display_name(session, consult[0].author_id)}):\n"
                   f"{consult[0].detail.strip()[:3000]}")
    return "\n".join(out) if out else "(empty — this is the first iteration)"


def _since_last(session: Session, goal: tm.TeamGoal, run: tm.TeamRun) -> str:
    """上一轮开始以来的时间线（人的留言、系统记录）。"""
    I = tm.TeamGoalIteration
    it_id = (run.context_json or {}).get("goal_iteration_id")
    this = session.get(I, it_id) if it_id else None
    prev = session.scalar(select(I).where(I.goal_id == goal.id, I.seq < (this.seq if this else 10 ** 9))
                          .order_by(I.seq.desc()).limit(1))
    since = prev.started_at if prev is not None else goal.created_at
    rows = list(session.scalars(select(tm.TeamGoalUpdate).where(
        tm.TeamGoalUpdate.goal_id == goal.id, tm.TeamGoalUpdate.created_at >= since)
        .order_by(tm.TeamGoalUpdate.created_at).limit(40)))
    return "\n".join(f"- {r.created_at[:16]} {'message from ' + display_name(session, r.author_id) if r.kind == 'comment' else r.event}: "
                     f"{r.content.strip()[:1200]}" for r in rows)


def goal_prompt(session: Session, run: tm.TeamRun) -> str:
    from awb_cp.team.goals import checks_of
    from awb_cp.team.issues import issue_views

    goal = session.get(tm.TeamGoal, run.goal_id) if run.goal_id else None
    if goal is None:
        return run.handoff_note or "The goal for this run no longer exists. Stop."
    role = (run.context_json or {}).get("goal_role") or "work"
    if role == "consult":
        out = (f"You are asked for a **second opinion** on goal **{goal.title}** (goal ID: `{goal.id}`), owned by "
               f"{owner_name(session, goal)}. It has not moved for several iterations. Read the verifier, the ledger "
               "and the latest check output below, look at the projects if you need to, and write your advice with "
               "`goal_ledger_update` (field `consult`): why it is stuck, and a concrete different approach. Do not "
               "change code, do not create issues.\n\n")
    else:
        squad_line = ""
        if goal.owner_type == ACTOR_SQUAD:
            squad_line = f" You lead squad **{owner_name(session, goal)}**, which owns this goal; use your squad members."
        out = (f"You are the owner of goal **{goal.title}** (goal ID: `{goal.id}`).{squad_line}\n\n"
               f"Why this iteration started:\n{run.handoff_note or 'Scheduled iteration.'}\n\n")
    out += f"Status: `{goal.status}`. Proposer: {display_name(session, goal.proposer_id)}.\n\n"
    if goal.description.strip():
        out += f"Description:\n{goal.description.strip()}\n\n"
    out += contract_lines(session, goal) + "\n\n"
    failing = [c for c in checks_of(session, [goal.id])[goal.id] if c.kind == "command" and c.state != "passed"
               and (c.output or "").strip()]
    if failing:
        out += "Latest output of the failing checks:\n" + "\n".join(
            f"- {c.name} (exit {c.exit_code}):\n```\n{c.output[-1500:]}\n```" for c in failing[:5]) + "\n\n"
    out += f"Work ledger:\n{_ledger_lines(session, goal)}\n\n"
    since = _since_last(session, goal, run)
    if since:
        out += f"Since the last iteration:\n{since}\n\n"
    issues = list(session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.goal_id == goal.id)
                                  .order_by(tm.TeamIssue.created_at.desc()).limit(40)))
    if issues:
        space = session.get(tm.TeamSpace, goal.space_id)
        prefix = space.issue_prefix if space else ""
        views = {v["id"]: v for v in issue_views(session, issues)}
        out += "Issues under this goal (newest first):\n" + "\n".join(
            f"- {prefix}-{i.number} `{i.status}` {i.title}"
            + (" — waits for your acceptance" if i.status == "in_review" and views.get(i.id, {}).get("creator_type")
               == ACTOR_EMPLOYEE else "")
            for i in issues) + "\n\n"
    subs = list(session.scalars(select(tm.TeamGoal).where(tm.TeamGoal.parent_id == goal.id)))
    if subs:
        out += "Sub-goals:\n" + "\n".join(
            f"- `{s.id}` `{s.status}` {s.title} — {owner_name(session, s)}"
            + (" — passed its checks, accept or send back with goal_accept_sub" if s.status == "verified" else "")
            for s in subs) + "\n\n"
    level = int(goal.ladder_level or 0)
    if role == "draft":
        out += ("The goal is drafting. Read the projects in scope, then propose how it will be judged done with "
                "`goal_verifier_propose`: checks the platform can run in a clean copy of a project (exit code 0 = pass; "
                "add a metric when progress is a number, and list the files each check reads in `protects`), or "
                "manual checks a human confirms at the end; plus the scope, constraints and first milestones. Do not "
                "start the work yet: it starts when the proposer confirms.\n")
    elif role == "escalate":
        out += ("**Escalation level 3.** The goal has not moved for several iterations, even after reflecting and a "
                "second opinion. Do not try again. Call `goal_escalate` with where things stand, what was tried, "
                "2–3 ways forward, your recommendation and anything that can be delivered now, then end the run.\n")
    elif role == "work":
        if level == 1:
            out += ("**Escalation level 1 — reflect.** The last iterations made no progress. Before doing anything, "
                    "look at the attempts above and write down why they did not work; then choose a clearly different "
                    "approach (not a variation of a failed one), record it as an attempt and restructure the "
                    "milestones if needed.\n")
        elif level == 2:
            out += ("**Escalation level 2.** A second opinion is in the ledger above. Address it: either follow it or "
                    "record in the ledger why not.\n")
        out += ("Take the next step now. If every check already passes, nothing else is needed; the platform moves "
                "the goal to review by itself.\n")
    return out


def goal_context_extension(session: Session, run: tm.TeamRun) -> str | None:
    """目标下所有运行（任务运行、子任务运行）每轮都带目标和委托单；目标运行自己的 prompt 里已有。"""
    if run.kind == "goal" or not run.goal_id:
        return None
    goal = session.get(tm.TeamGoal, run.goal_id)
    if goal is None or goal.status in ("achieved", "cancelled"):
        return None
    out = (f"[Goal context] This work is part of goal **{goal.title}** (`{goal.status}`, owner: "
           f"{owner_name(session, goal)}).\n")
    if goal.description.strip():
        out += goal.description.strip()[:1500] + "\n"
    out += contract_lines(session, goal) + "\n"
    return out


def register(router: APIRouter, ctx: TeamContext) -> None:
    engine = GoalEngine(ctx)
    ctx.services["goal_engine"] = engine
    ctx.bus.on("goal.updated", engine.on_goal_updated)
    ctx.bus.on("issue.updated", engine.on_issue_updated)
    ctx.bus.on("run.status_changed", engine.on_run_status_changed)
    ctx.jobs.add("team-goal-engine", 15.0, engine.tick)
    prompts = ctx.services.get("prompts")
    if prompts is not None:
        prompts.register_turn_extension(goal_context_extension)
