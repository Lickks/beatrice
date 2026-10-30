"""第 32 项：目标的起草计划、复盘唤醒、停滞与截止提醒（ADR-0026，CONTEXT「目标」）。

- 唤醒：``wake(goal, reason)`` 给负责人（数字员工，或小队的 leader）入队一次 ``kind="goal"`` 的运行；同一目标已有排队的
  就并进去，正在跑的后面只排一个。时机：建好（起草计划 / 开工）、确认计划、人留言、退回、解除停滞（goals.py 调），
  合并请求合并 / 驳回 / 合并失败（merge_requests.py 调），目标下任务完成 / 阻塞 / 最终失败、到了复盘间隔、
  子目标提交 / 达成 / 取消 / 停滞（这里订阅）
- 复盘结算：每条进展汇报（``goal.reported``）看上次汇报以来关键结果变没变，连续 ``stall_threshold`` 次没变就标停滞，
  只被开工类原因（``START_REASONS``：建好、确认计划、继续、改委托单）叫醒的那一轮写的汇报不算复盘（动了照样清零），
  推提出人和负责人所有者的收件箱；停滞期间不再自动唤醒，直到有人留言或解除。汇报里的待拍板推提出人收件箱
- 目标运行结束没写汇报：用最终输出补一条（和任务运行的兜底评论同一个道理），复盘照样结算
- 截止前 3 天仍有关键结果未达标，提醒提出人一次
- 说明与上下文：目标运行的这一轮 prompt；所有带 ``goal_id`` 的运行每轮带上目标标题、描述和关键结果当前值
"""

from __future__ import annotations

import logging
from datetime import date, timedelta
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
    new_id,
    now_dt,
    parse_iso,
    publish,
)
from awb_cp.team.statuses import effective_status

log = logging.getLogger("awb.cp.team.goal_reviews")

OPEN = ("planning", "active")
#: 开工类唤醒：重新起步、还没开始干，这一轮写的汇报不计「没变」次数（否则刚确认计划几分钟就会被判停滞）
START_REASONS = frozenset({"created", "plan_confirmed", "resumed", "contract_changed"})
#: 人发起的唤醒：停滞、已提交待确认时也要叫醒负责人
HUMAN_REASONS = ("created", "plan_confirmed", "comment", "reopened", "unstalled", "resumed", "contract_changed",
                 "merge_rejected", "merged")
#: ponytail: 每个目标每小时最多自动唤醒这么多次（事件风暴兜底）；人发起的不受限
AUTO_WAKES_PER_HOUR = 6
DUE_SOON_DAYS = 3
FALLBACK_REPORT_MAX = 8000

REASON_TEXT = {
    "created": "The goal was just created and handed to you.",
    "plan_confirmed": "The proposer confirmed your plan. Start executing it.",
    "comment": "A human left a message on the goal.",
    "reopened": "The proposer sent the goal back from review: it is not achieved yet.",
    "unstalled": "A human lifted the stall on this goal. Re-plan before creating more work.",
    "interval": "Scheduled review time.",
    "issue_done": "An issue under this goal was completed.",
    "issue_blocked": "An issue under this goal is blocked.",
    "issue_failed": "A run on an issue under this goal failed for good.",
    "sub_goal": "One of this goal's sub-goals changed state.",
    "resumed": "A human resumed the goal after the platform paused it (or answered your question).",
    "contract_changed": "A human changed the goal's contract.",
    "checks_failed": "You submitted the goal, but the platform's checks did not all pass. The goal stays active.",
    "merge_rejected": "The proposer rejected a merge request you opened.",
    "merge_failed": "The platform could not merge an approved merge request.",
    "merged": "The platform merged a merge request you opened. Continue the plan; if every done condition is now "
              "met, update the key results with evidence and call `goal_submit`.",
}


# ---------------------------------------------------------------------------
# 读
# ---------------------------------------------------------------------------


def kr_met(kr: tm.TeamGoalKeyResult) -> bool:
    cur, target = float(kr.current_value or 0), float(kr.target_value or 0)
    if kr.comparator == "lte":
        return cur <= target
    if kr.comparator == "eq":
        return abs(cur - target) < 1e-9
    return cur >= target


def key_results(session: Session, goal_id: str) -> list[tm.TeamGoalKeyResult]:
    return list(session.scalars(select(tm.TeamGoalKeyResult).where(tm.TeamGoalKeyResult.goal_id == goal_id)
                                .order_by(tm.TeamGoalKeyResult.position, tm.TeamGoalKeyResult.created_at)))


def _fmt(value: float) -> str:
    return f"{value:g}"


def kr_lines(session: Session, goal_id: str) -> str:
    sign = {"gte": "≥", "lte": "≤", "eq": "="}
    out = []
    for kr in key_results(session, goal_id):
        unit = f" {kr.unit}" if kr.unit else ""
        out.append(f"- `{kr.id}` {kr.name}: current {_fmt(kr.current_value)}{unit}, target "
                   f"{sign.get(kr.comparator, '≥')} {_fmt(kr.target_value)}{unit}"
                   f"{' (met)' if kr_met(kr) else ''}")
    return "\n".join(out) or "- (none defined yet)"


def owner_target(session: Session, goal: tm.TeamGoal) -> tuple[str, bool, str | None] | None:
    """负责人落到哪个数字员工：(employee_id, is_leader, squad_id)。"""
    if goal.owner_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, goal.owner_id)
        if squad is None or squad.archived_at:
            return None
        return squad.leader_id, True, squad.id
    if goal.owner_type == ACTOR_EMPLOYEE:
        return goal.owner_id, False, None
    return None


def owner_name(session: Session, goal: tm.TeamGoal) -> str:
    if goal.owner_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, goal.owner_id)
        return squad.name if squad else ""
    emp = session.get(tm.TeamEmployee, goal.owner_id)
    return emp.name if emp else ""


def owner_owners(session: Session, goal: tm.TeamGoal) -> list[str]:
    """负责人所有者：数字员工的所有者；小队是 leader 的所有者。"""
    target = owner_target(session, goal)
    emp = session.get(tm.TeamEmployee, target[0]) if target else None
    return [emp.owner_id] if emp else []


def _system_update(session: Session, goal: tm.TeamGoal, event: str, content: str) -> tm.TeamGoalUpdate:
    row = tm.TeamGoalUpdate(
        id=new_id("tgu"), goal_id=goal.id, space_id=goal.space_id, kind="system", author_type=ACTOR_SYSTEM,
        author_id="", content=content, achievements="", next_steps="", risks="", decisions_json=[],
        kr_changes_json=[], event=event, created_at=iso(),
    )
    session.add(row)
    session.flush()
    publish(session, "goal_update:created", {"goal_id": goal.id, "update": _update_view(session, row)}, space_id=goal.space_id)
    return row


def _update_view(session: Session, row: tm.TeamGoalUpdate) -> dict[str, Any]:
    from awb_cp.team.goals import update_view

    return update_view(session, row)


def _touch(session: Session, goal: tm.TeamGoal) -> None:
    from awb_cp.team.goals import goal_view

    goal.revision = int(goal.revision or 1) + 1
    goal.updated_at = iso()
    publish(session, "goal:updated", {"goal": goal_view(session, goal)}, space_id=goal.space_id)


# ---------------------------------------------------------------------------
# 服务
# ---------------------------------------------------------------------------


class GoalReviewService:
    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx

    # ---------------- 唤醒 ----------------

    def wake(self, session: Session, goal: tm.TeamGoal, reason: str, *, actor_type: str = ACTOR_SYSTEM,
             actor_id: str = "", note: str = "") -> str | None:
        """给负责人入队一次目标运行；返回运行 id（不唤醒时 None）。"""
        if goal.status not in OPEN and not (goal.status == "in_review" and reason in ("comment", "reopened")):
            return None
        if goal.stalled_at and reason not in HUMAN_REASONS:
            return None
        # 平台叫停期间只有「继续」能叫醒；其余的等继续时一并处理
        if goal.paused_at and reason != "resumed":
            return None
        target = owner_target(session, goal)
        if target is None:
            return None
        employee_id, is_leader, squad_id = target
        employee = session.get(tm.TeamEmployee, employee_id)
        if employee is None or not can_invoke_employee(session, employee, actor_type=ACTOR_SYSTEM, actor_id="",
                                                       originator_user_id=goal.proposer_id):
            log.info("goal %s owner %s cannot be woken for %s", goal.id, employee_id, reason)
            return None
        line = REASON_TEXT.get(reason, reason) + (f"\n{note.strip()}" if note and note.strip() else "")
        pending = session.scalar(
            select(tm.TeamRun).where(tm.TeamRun.goal_id == goal.id, tm.TeamRun.kind == "goal",
                                     tm.TeamRun.status.in_(("queued", "deferred")))
            .order_by(tm.TeamRun.created_at.desc()).limit(1))
        if pending is not None:
            context = dict(pending.context_json or {})
            context["goal_reasons"] = list(dict.fromkeys([*(context.get("goal_reasons") or []), reason]))
            pending.context_json = context
            if line not in (pending.handoff_note or ""):
                pending.handoff_note = "\n\n".join(x for x in (pending.handoff_note, line) if x)
            return pending.id
        if reason not in HUMAN_REASONS:
            since = iso_after(-3600)
            recent = session.scalar(select(func.count()).select_from(tm.TeamRun).where(
                tm.TeamRun.goal_id == goal.id, tm.TeamRun.kind == "goal", tm.TeamRun.created_at >= since))
            if (recent or 0) >= AUTO_WAKES_PER_HOUR:
                log.warning("goal %s auto wake %s skipped: %s runs in the last hour", goal.id, reason, recent)
                return None
        result = self.ctx.services["runs"].enqueue(
            session, employee_id=employee_id, kind="goal", trigger_source="goal", goal_id=goal.id,
            handoff_note=line, context={"goal_reasons": [reason], "trigger_summary": f"goal: {goal.title}"[:200]},
            is_leader=is_leader, squad_id=squad_id, originator_user_id=goal.proposer_id,
        )
        return result.get("run_id")

    # ---------------- 复盘结算 ----------------

    def on_reported(self, session: Session, goal: tm.TeamGoal, update: tm.TeamGoalUpdate, **_: Any) -> None:
        goal.last_review_at = iso()
        # 只被开工类原因叫醒的那一轮不算复盘；同一次运行里写了几份汇报也只算一次（之后的不再加一，动了照样清零）
        run = session.get(tm.TeamRun, update.run_id) if update.run_id else None
        reasons = set((run.context_json or {}).get("goal_reasons") or []) if run is not None else set()
        started = bool(reasons) and reasons <= START_REASONS
        repeat = started or (bool(update.run_id) and bool(session.scalar(select(func.count()).select_from(
            tm.TeamGoalUpdate).where(tm.TeamGoalUpdate.goal_id == goal.id, tm.TeamGoalUpdate.kind == "report",
                                     tm.TeamGoalUpdate.run_id == update.run_id, tm.TeamGoalUpdate.id != update.id))))
        if update.decisions_json:
            self._notify(session, goal, [goal.proposer_id], type="goal_decision", severity="action_required",
                         title=f"Goal \"{goal.title}\" needs your decision",
                         body="\n".join(f"- {d}" for d in update.decisions_json),
                         actor_type=update.author_type, actor_id=update.author_id,
                         details={"goal_id": goal.id, "update_id": update.id})
        if goal.status != "active":
            _touch(session, goal)
            return
        # 每条未达标的关键结果各自计数：任一条连续 stall_threshold 次复盘没动就停滞（全都没动自然也算）
        changed = {c.get("key_result_id") for c in update.kr_changes_json or []}
        stuck: list[tm.TeamGoalKeyResult] = []
        for kr in key_results(session, goal.id):
            if kr_met(kr) or kr.id in changed:
                kr.unchanged_reviews = 0
            elif not repeat:
                kr.unchanged_reviews = int(kr.unchanged_reviews or 0) + 1
            if kr.unchanged_reviews:
                stuck.append(kr)
        goal.unchanged_reviews = max((kr.unchanged_reviews for kr in stuck), default=0)
        threshold = max(1, int(goal.stall_threshold or 3))
        if not goal.stalled_at and goal.unchanged_reviews >= threshold:
            self.stall(session, goal, [kr for kr in stuck if kr.unchanged_reviews >= threshold])
            return
        _touch(session, goal)

    def stall(self, session: Session, goal: tm.TeamGoal, krs: list[tm.TeamGoalKeyResult]) -> None:
        goal.stalled_at = iso()
        n = int(goal.unchanged_reviews or 0)
        names = ", ".join(f"\"{kr.name}\"" for kr in krs) or "the key results"
        _system_update(session, goal, "stalled",
                       f"Stalled: {names} did not move in the last {n} reviews. The owner will not be woken and "
                       "cannot create new issues for this goal until someone leaves a message or lifts the stall.")
        self._notify(session, goal, [goal.proposer_id, *owner_owners(session, goal)], type="goal_stalled",
                     severity="action_required", title=f"Goal \"{goal.title}\" has stalled",
                     body=f"{names} did not move in {n} reviews in a row. Give direction or lift the stall.",
                     details={"goal_id": goal.id, "key_result_ids": [kr.id for kr in krs]})
        # 已排队、还没开跑的自动复盘作废；正在跑的让它跑完
        for run in session.scalars(select(tm.TeamRun).where(tm.TeamRun.goal_id == goal.id, tm.TeamRun.kind == "goal",
                                                           tm.TeamRun.status.in_(("queued", "deferred")))):
            self.ctx.services["runs"].cancel(session, run.id, actor_type=ACTOR_SYSTEM, actor_id="")
        _touch(session, goal)
        if goal.parent_id:
            parent = session.get(tm.TeamGoal, goal.parent_id)
            if parent is not None:
                self.wake(session, parent, "sub_goal", note=f"Sub-goal \"{goal.title}\" stalled.")

    def _notify(self, session: Session, goal: tm.TeamGoal, recipients: list[str], **kw: Any) -> None:
        inbox = self.ctx.services.get("inbox")
        if inbox is None:
            return
        for user_id in dict.fromkeys(r for r in recipients if r):
            inbox.notify(session, space_id=goal.space_id, recipient_id=user_id, **kw)

    # ---------------- 运行收尾：没写汇报就用输出补一条 ----------------

    def on_run_status_changed(self, session: Session, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
        if prev_status == run.status:
            return
        if run.goal_id and run.status in ("completed", "failed", "cancelled"):
            from awb_cp.team.goals import enforce_after_run

            enforce_after_run(session, self.ctx, run)
        if run.kind == "goal" and run.goal_id and run.status == "completed":
            self._fallback_report(session, run)
            return
        if run.status == "failed" and run.issue_id:
            from awb_cp.team.runs import will_retry

            issue = session.get(tm.TeamIssue, run.issue_id)
            goal = session.get(tm.TeamGoal, issue.goal_id) if issue is not None and issue.goal_id else None
            if goal is not None and not will_retry(run):
                self.wake(session, goal, "issue_failed", note=f"Issue {self._ident(session, issue)}: "
                          f"{(run.failure_reason or 'failed')}")

    def _fallback_report(self, session: Session, run: tm.TeamRun) -> None:
        from awb_cp.team.goals import report_kr_changes

        goal = session.get(tm.TeamGoal, run.goal_id)
        if goal is None or goal.status in ("achieved", "cancelled"):
            return
        wrote = session.scalar(select(func.count()).select_from(tm.TeamGoalUpdate).where(
            tm.TeamGoalUpdate.goal_id == goal.id, tm.TeamGoalUpdate.run_id == run.id,
            tm.TeamGoalUpdate.kind == "report"))
        # 起草计划阶段交的是计划，不算复盘
        if wrote or goal.status == "planning":
            return
        output = (run.result_output or "").strip()
        row = tm.TeamGoalUpdate(
            id=new_id("tgu"), goal_id=goal.id, space_id=goal.space_id, kind="report", author_type=ACTOR_EMPLOYEE,
            author_id=run.employee_id, run_id=run.id,
            content=output[:FALLBACK_REPORT_MAX] or "(The review run ended without a report.)",
            achievements="", next_steps="", risks="", decisions_json=[],
            kr_changes_json=report_kr_changes(session, goal), event="", created_at=iso(),
        )
        session.add(row)
        session.flush()
        publish(session, "goal_update:created", {"goal_id": goal.id, "update": _update_view(session, row)},
                space_id=goal.space_id, actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id)
        self.ctx.bus.emit(session, "goal.reported", goal=goal, update=row, actor_type=ACTOR_EMPLOYEE,
                          actor_id=run.employee_id, run_id=run.id)

    # ---------------- 目标下任务的变化 ----------------

    @staticmethod
    def _ident(session: Session, issue: tm.TeamIssue) -> str:
        space = session.get(tm.TeamSpace, issue.space_id)
        return f"{space.issue_prefix if space else ''}-{issue.number}"

    def on_issue_updated(self, session: Session, issue: tm.TeamIssue, prev: dict[str, Any], changes: set[str],
                         actor_type: str = "", actor_id: str = "", run_id: str | None = None, **_: Any) -> None:
        if "status" not in changes or not issue.goal_id:
            return
        goal = session.get(tm.TeamGoal, issue.goal_id)
        if goal is None:
            return
        if run_id:  # 负责人在本目标的复盘里自己改的，不再叫醒自己
            run = session.get(tm.TeamRun, run_id)
            if run is not None and run.kind == "goal" and run.goal_id == goal.id:
                return
        status = effective_status(session, issue.space_id, issue.status)
        reason = {"done": "issue_done", "blocked": "issue_blocked"}.get(status)
        if reason:
            self.wake(session, goal, reason, note=f"Issue {self._ident(session, issue)} \"{issue.title}\" is now "
                      f"`{issue.status}`.")

    def on_goal_updated(self, session: Session, goal: tm.TeamGoal, prev: dict[str, Any], changes: set[str],
                        **_: Any) -> None:
        if "plan_submitted_at" in changes and goal.plan_submitted_at and goal.status == "planning":
            self._notify(session, goal, [goal.proposer_id], type="goal_plan_submitted", severity="action_required",
                         title=f"Plan for goal \"{goal.title}\" is ready for your confirmation",
                         body=(goal.plan or "")[:2000], actor_type=goal.owner_type, actor_id=goal.owner_id,
                         details={"goal_id": goal.id})
        if "status" in changes:
            if goal.status == "active" and goal.next_review_at is None and goal.review_interval_seconds:
                goal.next_review_at = iso_after(int(goal.review_interval_seconds))
            if goal.status == "in_review":
                self._notify(session, goal, [goal.proposer_id], type="goal_submitted", severity="action_required",
                             title=f"Goal \"{goal.title}\" was submitted as achieved",
                             body="Check the key results and confirm, or send it back.",
                             details={"goal_id": goal.id})
            if goal.parent_id and goal.status in ("in_review", "achieved", "cancelled"):
                parent = session.get(tm.TeamGoal, goal.parent_id)
                if parent is not None:
                    self.wake(session, parent, "sub_goal", note=f"Sub-goal \"{goal.title}\" is now `{goal.status}`.")
        if "review_interval_seconds" in changes:
            goal.next_review_at = (iso_after(int(goal.review_interval_seconds))
                                   if goal.review_interval_seconds else None)

    # ---------------- 后台：复盘间隔、截止提醒 ----------------

    def tick(self) -> None:
        from awb_cp.team.goals import overdue, pause_goal

        with self.ctx.session() as session:
            now = now_dt()
            for goal in session.scalars(select(tm.TeamGoal).where(tm.TeamGoal.status.in_(OPEN),
                                                                  tm.TeamGoal.paused_at.is_(None),
                                                                  tm.TeamGoal.due_date.is_not(None))).all():
                if overdue(goal):
                    pause_goal(session, self.ctx, goal, "deadline", {"due_date": goal.due_date})
            for goal in session.scalars(select(tm.TeamGoal).where(tm.TeamGoal.status == "active",
                                                                  tm.TeamGoal.stalled_at.is_(None),
                                                                  tm.TeamGoal.paused_at.is_(None))).all():
                if not goal.review_interval_seconds:
                    continue
                due = parse_iso(goal.next_review_at)
                if due is None:
                    goal.next_review_at = iso_after(int(goal.review_interval_seconds))
                    continue
                if due <= now:
                    goal.next_review_at = iso_after(int(goal.review_interval_seconds))
                    self.wake(session, goal, "interval")
            today = now.date()
            for goal in session.scalars(select(tm.TeamGoal).where(tm.TeamGoal.status.in_(OPEN),
                                                                  tm.TeamGoal.due_date.is_not(None),
                                                                  tm.TeamGoal.due_reminded_at.is_(None))).all():
                try:
                    due_day = date.fromisoformat(goal.due_date or "")
                except ValueError:
                    continue
                if today < due_day - timedelta(days=DUE_SOON_DAYS):
                    continue
                unmet = [kr for kr in key_results(session, goal.id) if not kr_met(kr)]
                if not unmet:
                    continue
                goal.due_reminded_at = iso()
                names = ", ".join(kr.name for kr in unmet)
                _system_update(session, goal, "due_soon", f"Due {goal.due_date}; key results not met yet: {names}.")
                self._notify(session, goal, [goal.proposer_id], type="goal_due_soon", severity="attention",
                             title=f"Goal \"{goal.title}\" is due {goal.due_date}",
                             body=f"Not met yet: {names}", details={"goal_id": goal.id})


# ---------------------------------------------------------------------------
# 说明与上下文
# ---------------------------------------------------------------------------


def _open_issues(session: Session, goal: tm.TeamGoal, limit: int = 40) -> list[tm.TeamIssue]:
    return list(session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.goal_id == goal.id)
                                .order_by(tm.TeamIssue.created_at.desc()).limit(limit)))


def _assignee(session: Session, issue: tm.TeamIssue) -> str:
    if issue.assignee_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, issue.assignee_id)
        return emp.name if emp else ""
    if issue.assignee_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, issue.assignee_id)
        return f"squad {squad.name}" if squad else ""
    return display_name(session, issue.assignee_id)


GOAL_WORKFLOW = (
    "**This run is about a goal you own, not about a single issue.** A goal is a long-running result measured by its "
    "key results. You are responsible for the whole goal: planning, breaking it into issues and sub-goals, and "
    "reviewing progress. Humans confirm the plan and are the only ones who can mark it achieved.\n\n"
    "- Progress is measured by key results, not by how many issues are done. Only change a key result's current "
    "value with `goal_key_result_update` and attach evidence (an attachment, a CI link, or a comment); without "
    "evidence the update is rejected.\n"
    "- Issues you create while working on the goal are attached to it automatically, and so are their sub-issues. "
    "Pick the project for each issue yourself; a goal can span projects.\n"
    "- To hand part of the goal to another digital employee or squad, create a sub-goal with `goal_create` "
    "(`parent_id` = this goal). It runs its own reviews; you summarize it in yours.\n"
    "- When every key result is met, call `goal_submit`. You cannot confirm achievement, change the proposer, the "
    "owner, or the stall threshold.\n"
    "- If the key results do not move for several reviews in a row, the goal is marked stalled and handed to humans: "
    "you will not be woken and cannot create new issues for it until someone responds.\n"
    "- The goal's **contract** (below) is binding for you and for every run under the goal: stay in its scope, follow "
    "its constraints, and never change its protected files. The platform pauses the goal when the token budget is "
    "used up, when runs keep failing, when the due date passes, or when protected files change.\n"
    "- When one of the contract's stop conditions happens, or you are unsure about direction, or before anything you "
    "cannot undo: call `goal_question_ask` and end the run. The goal waits for the proposer's answer.\n"
    "- Never merge into or push to a project's default branch yourself. When a branch is ready, call "
    "`merge_request_create`; the platform opens the merge request and merges it (after the proposer approves, if "
    "the contract requires approval).\n\n"
)


def contract_lines(session: Session, goal: tm.TeamGoal) -> str:
    """委托单给数字员工看的那几行（目标运行和目标下的每次运行都带）。"""
    from awb_cp.team.goals import checks_of, goal_chain, project_names

    chain = goal_chain(session, goal)
    out = [f"Contract v{int(goal.contract_version or 1)}:"]
    if (goal.scope or "").strip() or goal.scope_project_ids_json:
        names = project_names(session, list(goal.scope_project_ids_json or []))
        projects = ", ".join(names.get(p, p) for p in goal.scope_project_ids_json or [])
        out.append("- Scope: " + " ".join(x for x in ((goal.scope or "").strip(),
                                                     f"(projects: {projects})" if projects else "") if x))
    protected = [p for g in chain for p in (g.protected_paths_json or [])]
    if protected:
        out.append("- Protected files (enforced; changing them pauses the goal): " + ", ".join(protected))
    if (goal.constraints or "").strip():
        out.append(f"- Constraints (follow them; the platform cannot check them): {goal.constraints.strip()}")
    hosts = next((g.ssh_hosts_json for g in chain if g.ssh_hosts_json is not None), None)
    if hosts is not None:
        out.append("- SSH hosts allowed (enforced): " + (", ".join(hosts) if hosts else "none"))
    out.append("- Merging into a default branch: "
               + ("needs the proposer's approval; use merge_request_create" if goal.require_merge_approval is not False
                  else "use merge_request_create; the platform merges it"))
    budgets = [f"{int(g.token_budget)} tokens" + ("" if g is goal else f" (parent goal {g.title!r})")
               for g in chain if g.token_budget]
    stops = [f"token budget {', '.join(budgets)} used up" if budgets else "",
             f"{int(goal.fail_limit)} failed runs in a row" if goal.fail_limit else "",
             f"past the due date {goal.due_date}" if goal.due_date else "", "protected files changed" if protected else ""]
    if any(stops):
        out.append("- The platform pauses the goal when: " + "; ".join(s for s in stops if s))
    if (goal.stop_when or "").strip():
        out.append(f"- Stop and ask (goal_question_ask) when: {goal.stop_when.strip()}")
    checks = checks_of(session, [goal.id])[goal.id]
    if checks:
        out.append("- Checks (done conditions besides the key results):")
        for c in checks:
            what = f"`{c.command}` must exit 0 (run by the platform)" if c.kind == "command" else "confirmed by a human"
            out.append(f"  - {c.name}: {what}; now {c.state}")
    if goal.paused_at:
        out.append(f"- PAUSED ({goal.pause_reason}): do not continue the work until a human resumes the goal.")
    return "\n".join(out)

GOAL_OUTPUT = (
    "## Output\n\n"
    "⚠️ **Every review run MUST end with exactly one `goal_report_create`** (what changed in the key results and the "
    "evidence, what was achieved this round, the next steps, risks, and any decisions you need from the proposer). "
    "While the goal is in `planning`, submit the plan with `goal_plan_submit` instead. Your terminal output is only "
    "used as a fallback report if you forget.\n\n"
)


def goal_prompt(session: Session, run: tm.TeamRun) -> str:
    goal = session.get(tm.TeamGoal, run.goal_id) if run.goal_id else None
    if goal is None:
        return run.handoff_note or "The goal for this run no longer exists. Stop."
    squad_line = ""
    if goal.owner_type == ACTOR_SQUAD:
        squad_line = f" You lead squad **{owner_name(session, goal)}**, which owns this goal; use your squad members."
    out = (f"You are the owner of goal **{goal.title}** (goal ID: `{goal.id}`).{squad_line}\n\n"
           f"Why you were woken:\n{run.handoff_note or 'Scheduled review.'}\n\n"
           f"Status: `{goal.status}`" + (f", due {goal.due_date}" if goal.due_date else "")
           + f". Proposer: {display_name(session, goal.proposer_id)}.\n\n")
    if goal.description.strip():
        out += f"Description:\n{goal.description.strip()}\n\n"
    out += f"Key results:\n{kr_lines(session, goal.id)}\n\n"
    out += contract_lines(session, goal) + "\n\n"
    if goal.plan.strip():
        out += f"Current plan{' (confirmed)' if goal.plan_confirmed_at else ''}:\n{goal.plan.strip()}\n\n"
    reports = list(session.scalars(select(tm.TeamGoalUpdate).where(tm.TeamGoalUpdate.goal_id == goal.id,
                                                                   tm.TeamGoalUpdate.kind == "report")
                                   .order_by(tm.TeamGoalUpdate.created_at.desc()).limit(3)))
    if reports:
        out += "Your latest progress reports (newest first; do not retry what you already dropped):\n" + "\n".join(
            f"- {r.created_at[:10]}: done: {(r.achievements or r.content or '').strip()[:600]}; next: "
            f"{(r.next_steps or '').strip()[:400]}"
            + (f"; tried and dropped: {r.abandoned.strip()[:600]}" if (r.abandoned or "").strip() else "")
            for r in reports) + "\n\n"
    issues = _open_issues(session, goal)
    if issues:
        out += "Issues under this goal (newest first):\n" + "\n".join(
            f"- {GoalReviewService._ident(session, i)} `{i.status}` {i.title}"
            + (f" — {_assignee(session, i)}" if i.assignee_id else "")
            for i in issues) + "\n\n"
    subs = list(session.scalars(select(tm.TeamGoal).where(tm.TeamGoal.parent_id == goal.id)))
    if subs:
        out += "Sub-goals:\n" + "\n".join(f"- `{g.id}` `{g.status}` {g.title} — {owner_name(session, g)}"
                                          for g in subs) + "\n\n"
    recent = list(session.scalars(select(tm.TeamGoalUpdate).where(tm.TeamGoalUpdate.goal_id == goal.id,
                                                                  tm.TeamGoalUpdate.kind == "comment")
                                  .order_by(tm.TeamGoalUpdate.created_at.desc()).limit(5)))
    if recent:
        out += "Latest messages from humans (newest first):\n" + "\n".join(
            f"- {display_name(session, c.author_id)}: {c.content.strip()[:1500]}" for c in recent) + "\n\n"
    if goal.status == "planning":
        out += ("Read the projects in scope first, then draft the plan and the contract: how you will reach the "
                "result, the first batch of issues or sub-goals, the done conditions (key results with numbers, and "
                "checks: a command the platform can run in a clean copy of a project, or something a human confirms), "
                "the scope, the files that must not change, constraints, and when you must stop and ask. The goal "
                "needs at least one done condition. Submit it with `goal_plan_submit` "
                f"(goal_id `{goal.id}`, `plan`, and the contract fields). "
                + ("Do not create issues until the proposer confirms the plan." if goal.require_plan_confirm else "")
                + "\n")
    elif goal.status == "in_review":
        out += ("The goal is waiting for the proposer to confirm it is achieved. Answer the latest message; only "
                "reopen work if the proposer asks for it.\n")
    else:
        out += ("Review now: read the results of the issues above, update key results with evidence, decide the "
                "next batch of issues (or sub-goals), then write your progress report with `goal_report_create`. If "
                "every key result is met, call `goal_submit`.\n")
    return out


def goal_context_extension(session: Session, run: tm.TeamRun) -> str | None:
    """目标下所有运行（任务运行、子任务运行）每轮都带目标和关键结果当前值；目标运行自己的 prompt 里已有。"""
    if run.kind == "goal" or not run.goal_id:
        return None
    goal = session.get(tm.TeamGoal, run.goal_id)
    if goal is None or goal.status in ("achieved", "cancelled"):
        return None
    out = (f"[Goal context] This work is part of goal **{goal.title}** (`{goal.status}`, owner: "
           f"{owner_name(session, goal)}).\n")
    if goal.description.strip():
        out += goal.description.strip()[:1500] + "\n"
    out += f"Key results now:\n{kr_lines(session, goal.id)}\n"
    out += contract_lines(session, goal) + "\n"
    if goal.stalled_at:
        out += "The goal is stalled: do not create new issues for it until a human responds.\n"
    return out


def register(router: APIRouter, ctx: TeamContext) -> None:
    service = GoalReviewService(ctx)
    ctx.services["goal_reviews"] = service
    ctx.bus.on("goal.reported", service.on_reported)
    ctx.bus.on("goal.updated", service.on_goal_updated)
    ctx.bus.on("issue.updated", service.on_issue_updated)
    ctx.bus.on("run.status_changed", service.on_run_status_changed)
    ctx.jobs.add("team-goal-reviews", 60.0, service.tick)
    prompts = ctx.services.get("prompts")
    if prompts is not None:
        prompts.register_turn_extension(goal_context_extension)
