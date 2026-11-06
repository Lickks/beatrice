"""目标（ADR-0032）：判据、委托单、工作账本的接口与数字员工工具；任务挂目标（issues.py 经 :func:`attach_issue_goal` 调进来）。

闭环（开轮、等运行、跑判据、结算、换路阶梯、退避、摘要）在 goal_engine.py；这里改了目标、来了事件，一律交给
``event(...)`` 记下原因，由引擎下一次 tick 开轮。

接口（团队空间成员；外人一律 404）：

- ``GET    /team/v1/spaces/{id}/goals?status=&parent_id=&project_id=&owner_type=&owner_id=`` 列表
- ``POST   /team/v1/spaces/{id}/goals``      新建；带检查 → running，不带 → drafting（负责人起草判据）
- ``GET    /team/v1/goals/{id}``              详情：判据（含历次结果）、迭代、账本、``wait``、用量、任务树、子目标、时间线
- ``PATCH  /team/v1/goals/{id}``              管理者：委托单与设置
- ``POST   /team/v1/goals/{id}/confirm-verifier`` 提出人：drafting → running
- ``POST   /team/v1/goals/{id}/achieve|reopen|cancel|resume``、``DELETE /team/v1/goals/{id}`` 管理者
- ``POST   /team/v1/goals/{id}/comments``     任何成员：留言；员工提问暂停时这条留言就是回答
- ``POST   /team/v1/goal-ledger/{id}/answer`` 任何成员：回答一条待定决策
- ``POST   /team/v1/goals/{id}/checks``、``PATCH|DELETE /team/v1/goal-checks/{id}`` 管理者：判据；人工检查 ``PATCH {confirmed}``
- ``POST   /team/v1/goals/{id}/run-checks``   管理者：立即复核命令检查
- ``GET    /team/v1/goals/{id}/contract-versions`` 成员：委托单历次版本

管理者 = 提出人 / 团队空间 owner / admin。
"""

from __future__ import annotations

import fnmatch
import math
import re
import sys
from collections import defaultdict
from datetime import date
from typing import Any

from fastapi import APIRouter, Body, Depends, Request
from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team import tools as tl
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ACTOR_SYSTEM,
    ROLE_ADMIN,
    ROLE_OWNER,
    RunIdentity,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    can_invoke_employee,
    display_name,
    iso,
    new_id,
    now_dt,
    ok,
    publish,
    require_member,
    user_dependency,
)

STATUSES = ("drafting", "running", "verified", "achieved", "cancelled")
OPEN = ("drafting", "running")
CLOSED = ("achieved", "cancelled")
COMPARATORS = ("gte", "lte", "eq")
CHECK_KINDS = ("command", "manual")
MERGE_POLICIES = ("gate", "approve")
CHECK_TIMEOUT_DEFAULT = 600
CHECK_TIMEOUT_RANGE = (10, 3600)
DEFAULT_STALL_THRESHOLD = 3
MAX_STALL_THRESHOLD = 50
PAUSE_REASONS = ("budget", "deadline", "protected_paths", "question", "escalated")
MAX_LIST_ITEMS = 100
MILESTONE_STATES = ("todo", "doing", "done", "dropped")
ATTEMPT_RESULTS = ("worked", "failed", "partial", "regressed")
#: 人发起的事件：清换路阶梯、不受每小时自动开轮上限
HUMAN_REASONS = frozenset({"created", "verifier_confirmed", "comment", "reopened", "resumed", "contract_changed",
                           "decision_answered", "merge_rejected", "merged"})
#: 委托单字段：接口里的名字 → 列名
CONTRACT_COLUMNS = {
    "scope": "scope", "scope_project_ids": "scope_project_ids_json", "constraints": "constraints",
    "protected_paths": "protected_paths_json", "token_budget": "token_budget", "ssh_hosts": "ssh_hosts_json",
    "merge_policy": "merge_policy",
}
#: 这些列变了就出一个新的委托单版本（另有检查的定义）
VERSIONED_COLUMNS = {"title": "title", "description": "description", "due_date": "due_date",
                     "auto_achieve": "auto_achieve", **CONTRACT_COLUMNS}
PATCHABLE = ("title", "description", "due_date", "stall_threshold", "owner_type", "owner_id", "auto_achieve",
             "consultant_id", *CONTRACT_COLUMNS)
#: 负责人起草判据时能填的委托单字段；额度、SSH 主机名单、合并方式是人给的边界
DRAFTABLE = ("scope", "scope_project_ids", "constraints", "protected_paths")


def _bad(message: str, code: str = "team_goal_invalid") -> TeamError:
    return TeamError(message, code)


# ---------------------------------------------------------------------------
# 指标
# ---------------------------------------------------------------------------


def metric_met(value: float | None, metric: dict[str, Any]) -> bool:
    if value is None:
        return False
    target = float(metric["target"])
    if metric["comparator"] == "lte":
        return value <= target
    if metric["comparator"] == "eq":
        return math.isclose(value, target, rel_tol=1e-9, abs_tol=1e-9)
    return value >= target


def metric_better(value: float | None, best: float | None, metric: dict[str, Any]) -> bool:
    """``value`` 比历史最好 ``best`` 更接近目标。"""
    if value is None:
        return False
    if best is None:
        return True
    target = float(metric["target"])
    if metric["comparator"] == "gte":
        return value > best and best < target
    if metric["comparator"] == "lte":
        return value < best and best > target
    return abs(value - target) < abs(best - target)


def read_metric(output: str, metric: dict[str, Any]) -> float | None:
    """输出里最后一处匹配的第一个捕获组；读不出数返回 None。"""
    try:
        matches = list(re.finditer(metric["pattern"], output or "", re.M))
    except re.error:
        return None
    if not matches:
        return None
    try:
        value = float(matches[-1].group(1))
    except (IndexError, TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def _metric_fields(raw: Any) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise _bad("metric must be an object {pattern, comparator, target, unit?}", "team_goal_check_invalid")
    pattern = str(raw.get("pattern") or "")
    if not pattern or len(pattern) > 500:
        raise _bad("metric.pattern is required (a regex, at most 500 characters)", "team_goal_check_invalid")
    try:
        if re.compile(pattern).groups < 1:
            raise _bad("metric.pattern needs a capture group for the number", "team_goal_check_invalid")
    except re.error as error:
        raise _bad(f"metric.pattern is not a valid regex: {error}", "team_goal_check_invalid") from error
    comparator = raw.get("comparator") or "gte"
    if comparator not in COMPARATORS:
        raise _bad("metric.comparator must be gte, lte or eq", "team_goal_check_invalid")
    target = raw.get("target")
    if isinstance(target, bool) or not isinstance(target, (int, float)) or not math.isfinite(target):
        raise _bad("metric.target must be a number", "team_goal_check_invalid")
    return {"pattern": pattern, "comparator": comparator, "target": float(target),
            "unit": str(raw.get("unit") or "")[:32]}


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


def project_names(session: Session, ids: list[str]) -> dict[str, str]:
    if not ids:
        return {}
    return dict(session.execute(select(tm.TeamProject.id, tm.TeamProject.title)
                                .where(tm.TeamProject.id.in_(ids))).tuples().all())


def checks_of(session: Session, goal_ids: list[str]) -> dict[str, list[tm.TeamGoalCheck]]:
    out: dict[str, list[tm.TeamGoalCheck]] = defaultdict(list)
    if goal_ids:
        for c in session.scalars(select(tm.TeamGoalCheck).where(tm.TeamGoalCheck.goal_id.in_(goal_ids))
                                 .order_by(tm.TeamGoalCheck.position, tm.TeamGoalCheck.created_at)):
            out[c.goal_id].append(c)
    return out


def result_view(row: tm.TeamGoalCheckResult) -> dict[str, Any]:
    return {"id": row.id, "check_id": row.check_id, "iteration_id": row.iteration_id,
            "merge_request_id": row.merge_request_id, "purpose": row.purpose, "state": row.state,
            "exit_code": row.exit_code, "metric_value": row.metric_value, "ref": row.ref, "output": row.output,
            "created_at": row.created_at}


def check_view(session: Session, c: tm.TeamGoalCheck, names: dict[str, str] | None = None,
               history: list[tm.TeamGoalCheckResult] | None = None) -> dict[str, Any]:
    if names is None:
        names = project_names(session, [c.project_id] if c.project_id else [])
    view = {"id": c.id, "goal_id": c.goal_id, "kind": c.kind, "name": c.name, "command": c.command or "",
            "project_id": c.project_id, "project_name": names.get(c.project_id or "", ""),
            "timeout_seconds": int(c.timeout_seconds or CHECK_TIMEOUT_DEFAULT), "metric": c.metric_json,
            "protects": list(c.protects_json or []), "state": c.state, "exit_code": c.exit_code,
            "output": c.output or "", "ref": c.ref or "", "metric_value": c.metric_value, "best_metric": c.best_metric,
            "checked_at": c.checked_at, "confirmed_by": c.confirmed_by,
            "confirmed_by_name": display_name(session, c.confirmed_by) if c.confirmed_by else "",
            "confirmed_at": c.confirmed_at, "position": c.position, "created_at": c.created_at,
            "updated_at": c.updated_at}
    if history is not None:
        view["history"] = [result_view(r) for r in history]
    return view


def verifier_summary(checks: list[tm.TeamGoalCheck]) -> dict[str, int]:
    command = [c for c in checks if c.kind == "command"]
    manual = [c for c in checks if c.kind == "manual"]
    return {"passed": sum(1 for c in command if c.state == "passed"), "total": len(command),
            "manual_passed": sum(1 for c in manual if c.state == "passed"), "manual_total": len(manual)}


def goal_views(session: Session, goals: list[tm.TeamGoal]) -> list[dict[str, Any]]:
    if not goals:
        return []
    ids = [g.id for g in goals]
    checks = checks_of(session, ids)
    counts = dict(session.execute(select(tm.TeamIssue.goal_id, func.count()).where(tm.TeamIssue.goal_id.in_(ids))
                                  .group_by(tm.TeamIssue.goal_id)).tuples().all())
    iterations = dict(session.execute(
        select(tm.TeamGoalIteration.goal_id, func.count()).where(tm.TeamGoalIteration.goal_id.in_(ids))
        .group_by(tm.TeamGoalIteration.goal_id)).tuples().all())
    names = project_names(session, sorted({p for g in goals for p in (g.scope_project_ids_json or [])}))
    out = []
    for g in goals:
        scope_ids = list(g.scope_project_ids_json or [])
        out.append({
            "id": g.id, "space_id": g.space_id, "parent_id": g.parent_id, "title": g.title,
            "description": g.description, "status": g.status, "owner_type": g.owner_type, "owner_id": g.owner_id,
            "owner_name": tl._actor_name(session, g.owner_type, g.owner_id),  # noqa: SLF001
            "proposer_id": g.proposer_id, "proposer_name": display_name(session, g.proposer_id),
            "due_date": g.due_date, "stall_threshold": int(g.stall_threshold), "auto_achieve": bool(g.auto_achieve),
            "consultant_id": g.consultant_id,
            "consultant_name": display_name(session, g.consultant_id) if g.consultant_id else "",
            "verifier_confirmed_at": g.verifier_confirmed_at, "verified_at": g.verified_at,
            "ladder_level": int(g.ladder_level or 0), "no_progress": int(g.no_progress or 0),
            "idle_level": int(g.idle_level or 0), "next_iteration_at": g.next_iteration_at,
            "pending_reasons": list(g.pending_reasons_json or []), "iteration_count": int(iterations.get(g.id, 0)),
            "issue_count": int(counts.get(g.id, 0)), "created_at": g.created_at, "updated_at": g.updated_at,
            "scope": g.scope or "", "scope_project_ids": scope_ids,
            "scope_projects": [{"id": p, "name": names.get(p, "")} for p in scope_ids],
            "constraints": g.constraints or "", "protected_paths": list(g.protected_paths_json or []),
            "token_budget": g.token_budget, "merge_policy": g.merge_policy or "gate",
            "ssh_hosts": None if g.ssh_hosts_json is None else list(g.ssh_hosts_json),
            "paused": bool(g.paused_at), "paused_at": g.paused_at, "pause_reason": g.pause_reason,
            "pause_detail": g.pause_detail_json, "contract_version": int(g.contract_version or 1),
            "checks_running": bool(g.checks_requested_at), "verifier": verifier_summary(checks[g.id]),
        })
    return out


def goal_view(session: Session, goal: tm.TeamGoal) -> dict[str, Any]:
    return goal_views(session, [goal])[0]


def update_view(session: Session, row: tm.TeamGoalUpdate) -> dict[str, Any]:
    return {"id": row.id, "goal_id": row.goal_id, "kind": row.kind, "event": row.event,
            "author_type": row.author_type, "author_id": row.author_id,
            "author_name": tl._actor_name(session, row.author_type, row.author_id),  # noqa: SLF001
            "run_id": row.run_id, "content": row.content, "created_at": row.created_at}


def ledger_view(session: Session, row: tm.TeamGoalLedgerEntry) -> dict[str, Any]:
    return {"id": row.id, "goal_id": row.goal_id, "kind": row.kind, "title": row.title, "detail": row.detail,
            "status": row.status, "parent_id": row.parent_id, "position": row.position,
            "options": list(row.options_json or []), "default": row.default_choice, "answer": row.answer,
            "answered_by": row.answered_by,
            "answered_by_name": display_name(session, row.answered_by) if row.answered_by else "",
            "answered_at": row.answered_at, "iteration_id": row.iteration_id, "author_type": row.author_type,
            "author_id": row.author_id,
            "author_name": tl._actor_name(session, row.author_type, row.author_id),  # noqa: SLF001
            "created_at": row.created_at, "updated_at": row.updated_at}


def ledger_rows(session: Session, goal_id: str, kind: str, *, limit: int | None = None,
                newest_first: bool = False) -> list[tm.TeamGoalLedgerEntry]:
    L = tm.TeamGoalLedgerEntry
    order = (L.created_at.desc(), L.id.desc()) if newest_first else (L.position, L.created_at, L.id)
    q = select(L).where(L.goal_id == goal_id, L.kind == kind).order_by(*order)
    return list(session.scalars(q.limit(limit) if limit else q))


def ledger_groups(session: Session, goal_id: str) -> dict[str, list[dict[str, Any]]]:
    return {
        "milestones": [ledger_view(session, r) for r in ledger_rows(session, goal_id, "milestone")],
        "attempts": [ledger_view(session, r) for r in ledger_rows(session, goal_id, "attempt", limit=30,
                                                                 newest_first=True)],
        "facts": [ledger_view(session, r) for r in ledger_rows(session, goal_id, "fact")],
        "decisions": [ledger_view(session, r) for r in ledger_rows(session, goal_id, "decision", limit=30,
                                                                  newest_first=True)],
        "consults": [ledger_view(session, r) for r in ledger_rows(session, goal_id, "consult", limit=5,
                                                                 newest_first=True)],
    }


def iteration_view(row: tm.TeamGoalIteration) -> dict[str, Any]:
    return {"id": row.id, "seq": int(row.seq), "role": row.role, "run_id": row.run_id,
            "reasons": list(row.reasons_json or []), "phase": row.phase, "passed": row.passed, "total": row.total,
            "progress": row.progress, "regressed": list(row.regressed_json or []),
            "ladder_level": int(row.ladder_level or 0), "ledger_missing": bool(row.ledger_missing),
            "tokens": int(row.tokens or 0), "started_at": row.started_at, "finished_at": row.finished_at}


def goal_tree_ids(session: Session, goal: tm.TeamGoal) -> list[str]:
    """这个目标和它所有层级的子目标。"""
    ids, frontier = [goal.id], [goal.id]
    while frontier:
        frontier = [i for i in session.scalars(select(tm.TeamGoal.id).where(tm.TeamGoal.parent_id.in_(frontier)))
                    if i not in ids]
        ids += frontier
    return ids


def issue_tree(session: Session, goal: tm.TeamGoal) -> list[dict[str, Any]]:
    """挂在目标上的任务及其各级子任务（子任务挂没挂目标都算），带创建者、负责人名字。"""
    from awb_cp.team.issues import issue_views

    rows = list(session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.goal_id == goal.id)))
    seen = {r.id for r in rows}
    frontier = list(seen)
    while frontier:
        kids = [r for r in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.parent_id.in_(frontier)))
                if r.id not in seen]
        seen |= {r.id for r in kids}
        rows += kids
        frontier = [r.id for r in kids]
    rows.sort(key=lambda r: r.number)
    out = []
    for view in issue_views(session, rows):
        view.pop("description", None)
        view["creator_name"] = tl._actor_name(session, view["creator_type"], view["creator_id"])  # noqa: SLF001
        view["assignee_name"] = tl._actor_name(session, view["assignee_type"], view["assignee_id"])  # noqa: SLF001
        out.append(view)
    return out


def _goal_runs(session: Session, goal: tm.TeamGoal, *, since: str | None = None) -> list[tm.TeamRun]:
    ids = goal_tree_ids(session, goal)
    issue_ids = select(tm.TeamIssue.id).where(tm.TeamIssue.goal_id.in_(ids))
    conds: list[Any] = [or_(tm.TeamRun.goal_id.in_(ids),
                            and_(tm.TeamRun.goal_id.is_(None), tm.TeamRun.issue_id.in_(issue_ids)))]
    if since:
        conds.append(tm.TeamRun.created_at >= since)
    return list(session.scalars(select(tm.TeamRun).where(*conds)))


def goal_usage(session: Session, goal: tm.TeamGoal) -> dict[str, Any]:
    """已花额度（本目标和子目标下的运行），加近 24 小时的消耗速度和按这个速度预计用完的时刻。"""
    from awb_cp.team.core import iso_after
    from awb_cp.team.usage import TOKEN_FIELDS, totals, unpriced_models

    runs = _goal_runs(session, goal)
    out = {**totals(runs), "unpriced_models": unpriced_models(runs)}
    out["total_tokens"] = sum(int(out.get(f) or 0) for f in TOKEN_FIELDS)
    recent = _goal_runs(session, goal, since=iso_after(-86400))
    burn = sum(int(totals(recent).get(f) or 0) for f in TOKEN_FIELDS)
    out["burn_per_day"] = burn
    budget = effective_budget(session, goal)
    out["budget"] = budget
    out["projected_exhaust_at"] = None
    if budget is not None and burn > 0:
        left = max(0, budget["limit"] - budget["used"])
        out["projected_exhaust_at"] = iso_after(left / burn * 86400)
    return out


def tokens_used(session: Session, goal: tm.TeamGoal) -> int:
    from awb_cp.team.usage import TOKEN_FIELDS, totals

    return sum(int(totals(_goal_runs(session, goal)).get(f) or 0) for f in TOKEN_FIELDS)


def effective_budget(session: Session, goal: tm.TeamGoal) -> dict[str, Any] | None:
    """离目标最近的设了额度上限的目标（自己或上级）：``{goal_id, limit, used}``；都没设 None。"""
    for g in goal_chain(session, goal):
        if g.token_budget:
            return {"goal_id": g.id, "limit": int(g.token_budget), "used": tokens_used(session, g)}
    return None


def goal_chain(session: Session, goal: tm.TeamGoal) -> list[tm.TeamGoal]:
    """这个目标和它的各级上级目标（近的在前）。"""
    chain, seen = [goal], {goal.id}
    while chain[-1].parent_id and chain[-1].parent_id not in seen:
        parent = session.get(tm.TeamGoal, chain[-1].parent_id)
        if parent is None:
            break
        chain.append(parent)
        seen.add(parent.id)
    return chain


def root_of(session: Session, goal: tm.TeamGoal) -> tm.TeamGoal:
    return goal_chain(session, goal)[-1]


def paused_goal_for(session: Session, goal_id: str | None) -> tm.TeamGoal | None:
    """运行所属目标或它的上级被暂停了就返回那个被暂停的目标（runs._claimable 用）。"""
    goal = session.get(tm.TeamGoal, goal_id) if goal_id else None
    if goal is None:
        return None
    return next((g for g in goal_chain(session, goal) if g.paused_at and g.status not in CLOSED), None)


def effective_ssh_hosts(session: Session, goal_id: str | None) -> list[str] | None:
    """离运行最近的设了 SSH 主机名单的目标；都没设返回 None（不限）。"""
    goal = session.get(tm.TeamGoal, goal_id) if goal_id else None
    if goal is None:
        return None
    for g in goal_chain(session, goal):
        if g.ssh_hosts_json is not None:
            return [str(h) for h in g.ssh_hosts_json]
    return None


def protected_patterns(session: Session, goal: tm.TeamGoal) -> list[str]:
    """不许改的文件：这条链上每个目标的委托单 + 各自检查的 ``protects``。"""
    chain = goal_chain(session, goal)
    out = [p for g in chain for p in (g.protected_paths_json or [])]
    for rows in checks_of(session, [g.id for g in chain]).values():
        out += [p for c in rows for p in (c.protects_json or [])]
    return list(dict.fromkeys(out))


def goal_detail(session: Session, goal: tm.TeamGoal) -> dict[str, Any]:
    from awb_cp.team.goal_engine import wait_state
    from awb_cp.team.merge_requests import goal_merge_requests

    view = goal_view(session, goal)
    rows = checks_of(session, [goal.id])[goal.id]
    history: dict[str, list[tm.TeamGoalCheckResult]] = defaultdict(list)
    R = tm.TeamGoalCheckResult
    for r in session.scalars(select(R).where(R.goal_id == goal.id).order_by(R.created_at.desc()).limit(30 * 20)):
        if len(history[r.check_id]) < 30:
            history[r.check_id].append(r)
    names = project_names(session, sorted({c.project_id for c in rows if c.project_id}))
    view["checks"] = [check_view(session, c, names, list(reversed(history.get(c.id, [])))) for c in rows]
    view["iterations"] = [iteration_view(r) for r in session.scalars(
        select(tm.TeamGoalIteration).where(tm.TeamGoalIteration.goal_id == goal.id)
        .order_by(tm.TeamGoalIteration.seq.desc()).limit(20))]
    view["ledger"] = ledger_groups(session, goal.id)
    view["wait"] = wait_state(session, goal)
    view["usage"] = goal_usage(session, goal)
    view["issues"] = issue_tree(session, goal)
    view["sub_goals"] = goal_views(session, list(session.scalars(
        select(tm.TeamGoal).where(tm.TeamGoal.parent_id == goal.id).order_by(tm.TeamGoal.created_at))))
    view["updates"] = [update_view(session, u) for u in session.scalars(
        select(tm.TeamGoalUpdate).where(tm.TeamGoalUpdate.goal_id == goal.id).order_by(tm.TeamGoalUpdate.created_at))]
    view["merge_requests"] = goal_merge_requests(session, goal.id)
    return view


# ---------------------------------------------------------------------------
# 读取与校验
# ---------------------------------------------------------------------------


def get_goal(session: Session, goal_id: str, space_id: str | None = None) -> tm.TeamGoal:
    goal = session.get(tm.TeamGoal, goal_id) if goal_id else None
    if goal is None or (space_id is not None and goal.space_id != space_id):
        raise TeamNotFound("goal not found", "team_goal_not_found")
    return goal


def load_goal_for_user(session: Session, goal_id: str, user_id: str) -> tuple[tm.TeamGoal, str]:
    """取目标并校验成员资格；外人与不存在同样 404。返回 (目标, 角色)。"""
    goal = get_goal(session, goal_id)
    return goal, require_member(session, goal.space_id, user_id)


def _require_manager(goal: tm.TeamGoal, user_id: str, role: str) -> None:
    if user_id != goal.proposer_id and role not in (ROLE_OWNER, ROLE_ADMIN):
        raise TeamForbidden("only the proposer or a team-space owner / admin can do this", "team_goal_forbidden")


def _check_owner(session: Session, space_id: str, owner_type: Any, owner_id: Any, proposer_id: str) -> None:
    """负责人是本团队空间的数字员工或小队（看 leader），且提出人能让它干活（Access）。"""
    if owner_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, str(owner_id or ""))
        if emp is None or emp.space_id != space_id or emp.archived_at:
            raise _bad("owner must be an active digital employee of this team space", "team_goal_owner_invalid")
    elif owner_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, str(owner_id or ""))
        if squad is None or squad.space_id != space_id or squad.archived_at:
            raise _bad("owner must be an active squad of this team space", "team_goal_owner_invalid")
        emp = session.get(tm.TeamEmployee, squad.leader_id)
        if emp is None or emp.archived_at:
            raise _bad("squad leader is archived", "team_goal_owner_invalid")
    else:
        raise _bad("owner_type must be 'employee' or 'squad'", "team_goal_owner_invalid")
    if not can_invoke_employee(session, emp, actor_type=ACTOR_MEMBER, actor_id=proposer_id):
        raise TeamForbidden("the proposer cannot assign work to this owner", "team_invoke_forbidden")


def _check_consultant(session: Session, space_id: str, consultant_id: Any, proposer_id: str) -> str | None:
    if consultant_id in (None, ""):
        return None
    emp = session.get(tm.TeamEmployee, str(consultant_id))
    if emp is None or emp.space_id != space_id or emp.archived_at:
        raise _bad("consultant must be an active digital employee of this team space", "team_goal_owner_invalid")
    if not can_invoke_employee(session, emp, actor_type=ACTOR_MEMBER, actor_id=proposer_id):
        raise TeamForbidden("the proposer cannot assign work to this consultant", "team_invoke_forbidden")
    return emp.user_id


def _settings(session: Session, space_id: str, proposer_id: str, body: dict[str, Any], *,
              create: bool) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if "title" in body or create:
        title = str(body.get("title") or "").strip()
        if not title:
            raise _bad("title is required")
        out["title"] = title[:512]
    if "description" in body or create:
        out["description"] = str(body.get("description") or "")
    if body.get("due_date") not in (None, ""):
        try:
            out["due_date"] = date.fromisoformat(str(body["due_date"])).isoformat()
        except ValueError as error:
            raise _bad("invalid due_date format, expected YYYY-MM-DD") from error
    elif "due_date" in body or create:
        out["due_date"] = None
    if "stall_threshold" in body:
        value = body["stall_threshold"]
        if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_STALL_THRESHOLD:
            raise _bad(f"stall_threshold must be an integer between 1 and {MAX_STALL_THRESHOLD}")
        out["stall_threshold"] = value
    elif create:
        out["stall_threshold"] = DEFAULT_STALL_THRESHOLD
    if "auto_achieve" in body:
        if not isinstance(body["auto_achieve"], bool):
            raise _bad("auto_achieve must be a boolean")
        out["auto_achieve"] = body["auto_achieve"]
    elif create:
        out["auto_achieve"] = False
    if "consultant_id" in body or create:
        out["consultant_id"] = _check_consultant(session, space_id, body.get("consultant_id"), proposer_id)
    return out


def _str_list(value: Any, field: str, *, size: int = 512) -> list[str]:
    if not isinstance(value, list) or len(value) > MAX_LIST_ITEMS:
        raise _bad(f"{field} must be a list of at most {MAX_LIST_ITEMS} strings")
    out = []
    for item in value:
        if not isinstance(item, str) or not item.strip():
            raise _bad(f"{field} items must be non-empty strings")
        out.append(item.strip()[:size])
    return list(dict.fromkeys(out))


def _budget(value: Any) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise _bad("token_budget must be an integer >= 1", "team_goal_budget_required")
    return value


def _contract(session: Session, space_id: str, body: dict[str, Any], *, create: bool,
              only: tuple[str, ...] = tuple(CONTRACT_COLUMNS)) -> dict[str, Any]:
    """委托单字段 → 列值（只取 ``only`` 里的；新建时没给的填默认）。"""
    def given(key: str) -> bool:
        return key in only and key in body

    out: dict[str, Any] = {}
    for key in ("scope", "constraints"):
        if given(key) or create:
            out[key] = str(body.get(key) or "")
    if given("scope_project_ids") or create:
        ids = _str_list(body.get("scope_project_ids") or [], "scope_project_ids", size=64)
        for pid in ids:
            project = session.get(tm.TeamProject, pid)
            if project is None or project.space_id != space_id:
                raise _bad(f"project {pid} is not in this team space", "team_goal_project_invalid")
        out["scope_project_ids_json"] = ids
    if given("protected_paths") or create:
        out["protected_paths_json"] = [p.removeprefix("./") for p in
                                       _str_list(body.get("protected_paths") or [], "protected_paths")]
    if given("token_budget") or create:
        out["token_budget"] = _budget(body.get("token_budget"))
    if given("ssh_hosts"):
        hosts = body["ssh_hosts"]
        out["ssh_hosts_json"] = None if hosts is None else _str_list(hosts, "ssh_hosts", size=256)
    elif create:
        out["ssh_hosts_json"] = None
    if given("merge_policy") or create:
        policy = body.get("merge_policy") or ("gate" if create and "merge_policy" not in body else None)
        if policy not in MERGE_POLICIES:
            raise _bad("merge_policy must be 'gate' or 'approve'")
        out["merge_policy"] = policy
    return out


def _check_fields(session: Session, space_id: str, raw: Any, *, kind: str | None = None) -> dict[str, Any]:
    """一条检查的字段。``kind`` 给了表示改已有的那条（部分字段）。"""
    if not isinstance(raw, dict):
        raise _bad("each check must be an object", "team_goal_check_invalid")
    partial = kind is not None
    out: dict[str, Any] = {}
    if not partial:
        kind = raw.get("kind")
        if kind not in CHECK_KINDS:
            raise _bad("check kind must be 'command' or 'manual'", "team_goal_check_invalid")
        out["kind"] = kind
    if "name" in raw or not partial:
        name = str(raw.get("name") or "").strip()
        if not name:
            raise _bad("check name is required", "team_goal_check_invalid")
        out["name"] = name[:256]
    if kind != "command":
        return out
    if "command" in raw or not partial:
        command = str(raw.get("command") or "").strip()
        if not command:
            raise _bad("a command check needs a command", "team_goal_check_invalid")
        out["command"] = command
    if "project_id" in raw or not partial:
        pid = str(raw.get("project_id") or "")
        project = session.get(tm.TeamProject, pid) if pid else None
        if project is None or project.space_id != space_id:
            raise _bad("a command check needs a project of this team space", "team_goal_check_invalid")
        out["project_id"] = pid
    if "timeout_seconds" in raw:
        value, (low, high) = raw["timeout_seconds"], CHECK_TIMEOUT_RANGE
        if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
            raise _bad(f"timeout_seconds must be an integer between {low} and {high}", "team_goal_check_invalid")
        out["timeout_seconds"] = value
    if "metric" in raw:
        out["metric_json"] = _metric_fields(raw["metric"])
    if "protects" in raw:
        out["protects_json"] = [p.removeprefix("./") for p in _str_list(raw["protects"] or [], "protects")]
    return out


def _parse_checks(session: Session, space_id: str, raw: Any) -> list[dict[str, Any]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise _bad("checks must be a list", "team_goal_check_invalid")
    return [_check_fields(session, space_id, item) for item in raw]


def _add_checks(session: Session, goal: tm.TeamGoal, items: list[dict[str, Any]]) -> None:
    now = iso()
    base = session.scalar(select(func.max(tm.TeamGoalCheck.position)).where(tm.TeamGoalCheck.goal_id == goal.id)) or 0
    for i, item in enumerate(items, start=1):
        session.add(tm.TeamGoalCheck(
            id=new_id("tgck"), goal_id=goal.id, space_id=goal.space_id, kind=item["kind"], name=item["name"],
            command=item.get("command", ""), project_id=item.get("project_id"),
            timeout_seconds=item.get("timeout_seconds", CHECK_TIMEOUT_DEFAULT), position=float(base) + i,
            metric_json=item.get("metric_json"), protects_json=item.get("protects_json", []),
            state="pending", output="", ref="", created_at=now, updated_at=now))
    session.flush()


def _drop_checks(session: Session, goal_id: str) -> None:
    session.execute(delete(tm.TeamGoalCheckResult).where(tm.TeamGoalCheckResult.goal_id == goal_id))
    session.execute(delete(tm.TeamGoalCheck).where(tm.TeamGoalCheck.goal_id == goal_id))


def check_count(session: Session, goal_id: str) -> int:
    return int(session.scalar(select(func.count()).select_from(tm.TeamGoalCheck)
                              .where(tm.TeamGoalCheck.goal_id == goal_id)) or 0)


def _require_verifier(session: Session, goal_id: str) -> None:
    if not check_count(session, goal_id):
        raise _bad("the goal needs at least one check in its verifier", "team_goal_verifier_required")


# ---------------------------------------------------------------------------
# 委托单版本
# ---------------------------------------------------------------------------


def contract_snapshot(session: Session, goal: tm.TeamGoal) -> dict[str, Any]:
    view = goal_view(session, goal)
    snap = {key: view[key] for key in VERSIONED_COLUMNS}
    snap["checks"] = [{"kind": c.kind, "name": c.name, "command": c.command or "", "project_id": c.project_id,
                       "timeout_seconds": int(c.timeout_seconds or CHECK_TIMEOUT_DEFAULT), "metric": c.metric_json,
                       "protects": list(c.protects_json or [])}
                      for c in checks_of(session, [goal.id])[goal.id]]
    return snap


def _record_contract(session: Session, goal: tm.TeamGoal, changed: list[str], *, actor_type: str,
                     actor_id: str) -> None:
    session.add(tm.TeamGoalContractVersion(
        id=new_id("tgcv"), goal_id=goal.id, space_id=goal.space_id, version=int(goal.contract_version or 1),
        snapshot_json=contract_snapshot(session, goal), changed_json=sorted(changed), author_type=actor_type,
        author_id=actor_id or "", created_at=iso()))
    session.flush()


def contract_changed(session: Session, ctx: TeamContext, goal: tm.TeamGoal, changed: set[str], *,
                     actor_type: str, actor_id: str) -> None:
    """委托单变了：版本 +1、存快照、记时间线；人改的、目标在推进中就记一个事件让负责人按新版干。调用方负责 ``_save``。"""
    if not changed:
        return
    goal.contract_version = int(goal.contract_version or 1) + 1
    _record_contract(session, goal, sorted(changed), actor_type=actor_type, actor_id=actor_id)
    fields = ", ".join(sorted(changed))
    add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id,
                 event="contract_updated", content=f"v{goal.contract_version}: {fields}")
    if actor_type == ACTOR_MEMBER and goal.status == "running":
        event(session, ctx, goal, "contract_changed")


def contract_versions(session: Session, goal: tm.TeamGoal) -> list[dict[str, Any]]:
    rows = session.scalars(select(tm.TeamGoalContractVersion).where(tm.TeamGoalContractVersion.goal_id == goal.id)
                           .order_by(tm.TeamGoalContractVersion.version.desc(),
                                     tm.TeamGoalContractVersion.created_at.desc()))
    return [{"id": r.id, "version": int(r.version), "snapshot": r.snapshot_json or {}, "changed": r.changed_json or [],
             "author_type": r.author_type, "author_id": r.author_id,
             "author_name": tl._actor_name(session, r.author_type, r.author_id),  # noqa: SLF001
             "created_at": r.created_at} for r in rows]


# ---------------------------------------------------------------------------
# 平台叫停（硬边界）
# ---------------------------------------------------------------------------


def overdue(goal: tm.TeamGoal) -> bool:
    try:
        return bool(goal.due_date) and date.fromisoformat(goal.due_date or "") < now_dt().date()
    except ValueError:
        return False


def protected_hits(patterns: list[str], files: list[str]) -> list[str]:
    """改动文件里命中「不许改」的；``dir/`` 结尾的模式管整个目录，其余按 glob（``*`` 跨目录）。"""
    hits = []
    for path in files:
        name = str(path).removeprefix("./")
        for pattern in patterns:
            if (pattern.endswith("/") and name.startswith(pattern)) or name == pattern or \
                    fnmatch.fnmatchcase(name, pattern):
                hits.append(name)
                break
    return hits


def pause_text(reason: str, detail: dict[str, Any]) -> str:
    if reason == "budget":
        return f"Paused: token budget used up ({detail.get('used')} of {detail.get('budget')} tokens)."
    if reason == "deadline":
        return f"Paused: past the due date {detail.get('due_date')}."
    if reason == "protected_paths":
        files = ", ".join(detail.get("files") or [])
        where = f" in {detail['issue_identifier']}" if detail.get("issue_identifier") else ""
        return f"Paused: protected files were changed{where}: {files}."
    if reason == "question":
        return f"The owner stopped to ask: {detail.get('question') or ''}"
    if reason == "escalated":
        return f"The owner tried every way it could and needs a decision: {detail.get('summary') or ''}"
    return f"Paused: {reason}."


def cancel_queued_goal_runs(session: Session, ctx: TeamContext, goal: tm.TeamGoal) -> None:
    """作废排队中、还没开跑的目标运行；正在跑的让它跑完。暂停、关闭、删除目标时调。"""
    runs = ctx.services.get("runs")
    if runs is None:
        return
    for run in list(session.scalars(select(tm.TeamRun).where(
            tm.TeamRun.goal_id == goal.id, tm.TeamRun.kind == "goal", tm.TeamRun.status.in_(("queued", "deferred"))))):
        runs.cancel(session, run.id, actor_type=ACTOR_SYSTEM, actor_id="")


def pause_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, reason: str, detail: dict[str, Any], *,
               actor_type: str = ACTOR_SYSTEM, actor_id: str = "") -> bool:
    """平台叫停：记时间线、作废排队中的目标运行、推提出人（和负责人所有者）收件箱。已暂停或已关闭时不动，返回 False。"""
    from awb_cp.team.goal_engine import owner_owners

    if goal.paused_at or goal.status in CLOSED:
        return False
    prev = _snapshot(goal)
    changes = _assign(goal, {"paused_at": iso(), "pause_reason": reason, "pause_detail_json": detail})
    text = pause_text(reason, detail)
    add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id,
                 event={"question": "question", "escalated": "escalated"}.get(reason, "paused"), content=text)
    cancel_queued_goal_runs(session, ctx, goal)
    inbox = ctx.services.get("inbox")
    if inbox is not None:
        recipients = [goal.proposer_id] if reason in ("question", "escalated") else \
            [goal.proposer_id, *owner_owners(session, goal)]
        title = {"question": f"Goal \"{goal.title}\": the owner has a question",
                 "escalated": f"Goal \"{goal.title}\" needs your decision"}.get(
            reason, f"Goal \"{goal.title}\" was paused")
        for user_id in dict.fromkeys(r for r in recipients if r):
            inbox.notify(session, space_id=goal.space_id, recipient_id=user_id, type="goal_paused",
                         severity="action_required", title=title, body=text, actor_type=actor_type,
                         actor_id=actor_id or None, details={"goal_id": goal.id, "reason": reason, "detail": detail})
    _save(session, ctx, goal, prev, changes, actor_type=actor_type, actor_id=actor_id)
    return True


def _unpause(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_id: str, content: str) -> None:
    prev = _snapshot(goal)
    changes = _assign(goal, {"paused_at": None, "pause_reason": None, "pause_detail_json": None})
    add_timeline(session, goal, kind="system", author_type=ACTOR_MEMBER, author_id=actor_id, event="resumed",
                 content=content)
    _save(session, ctx, goal, prev, changes, actor_type=ACTOR_MEMBER, actor_id=actor_id)
    if goal.status in OPEN:
        event(session, ctx, goal, "resumed")


def resume_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_id: str, content: str = "") -> None:
    if not goal.paused_at:
        raise TeamConflict("goal is not paused", "team_goal_not_paused")
    if goal.pause_reason == "budget":
        budget = effective_budget(session, goal)
        if budget is not None and budget["used"] >= budget["limit"]:
            raise TeamConflict("the goal is still over its token budget: raise token_budget first",
                               "team_goal_budget_exceeded")
    if goal.pause_reason == "deadline" and overdue(goal):
        raise TeamConflict("the goal is still past its due date: change due_date first", "team_goal_overdue")
    _unpause(session, ctx, goal, actor_id=actor_id, content=content)


def enforce_after_run(session: Session, ctx: TeamContext, run: tm.TeamRun) -> None:
    """一次运行结束后查硬边界：改了不许改的文件、额度用完（本目标或上级的上限）。"""
    goal = session.get(tm.TeamGoal, run.goal_id) if run.goal_id else None
    if goal is None or goal.status in CLOSED:
        return
    patterns = protected_patterns(session, goal)
    hits = protected_hits(patterns, list(run.changed_files_json or [])) if patterns else []
    if hits:
        issue = session.get(tm.TeamIssue, run.issue_id) if run.issue_id else None
        space = session.get(tm.TeamSpace, goal.space_id)
        ident = f"{space.issue_prefix}-{issue.number}" if issue is not None and space is not None else ""
        pause_goal(session, ctx, goal, "protected_paths",
                   {"files": hits[:50], "issue_id": run.issue_id, "issue_identifier": ident, "run_id": run.id})
    for g in goal_chain(session, goal):
        if g.token_budget and g.status not in CLOSED and not g.paused_at:
            used = tokens_used(session, g)
            if used >= int(g.token_budget):
                pause_goal(session, ctx, g, "budget", {"used": used, "budget": int(g.token_budget)})


def request_checks(session: Session, ctx: TeamContext, goal: tm.TeamGoal, purpose: str, *, actor_type: str,
                   actor_id: str) -> bool:
    """请平台跑一遍命令检查（goal_checks.py 异步跑）。没有命令检查返回 False；已在排队时一轮结算优先。"""
    if not any(c.kind == "command" for c in checks_of(session, [goal.id])[goal.id]):
        return False
    prev = _snapshot(goal)
    purpose = "iteration" if "iteration" in (purpose, goal.checks_purpose) else purpose
    changes = _assign(goal, {"checks_requested_at": goal.checks_requested_at or iso(), "checks_purpose": purpose})
    _save(session, ctx, goal, prev, changes, actor_type=actor_type, actor_id=actor_id)
    return True


# ---------------------------------------------------------------------------
# 写入（服务函数）
# ---------------------------------------------------------------------------


def _snapshot(goal: tm.TeamGoal) -> dict[str, Any]:
    return {c.key: getattr(goal, c.key) for c in tm.TeamGoal.__table__.columns}


def _assign(goal: tm.TeamGoal, values: dict[str, Any]) -> set[str]:
    changes = {k for k, v in values.items() if getattr(goal, k) != v}
    for k in changes:
        setattr(goal, k, values[k])
    return changes


def _save(session: Session, ctx: TeamContext, goal: tm.TeamGoal, prev: dict[str, Any], changes: set[str], *,
          actor_type: str, actor_id: str) -> None:
    if not changes:
        return
    goal.revision = int(goal.revision) + 1
    goal.updated_at = iso()
    ctx.bus.emit(session, "goal.updated", goal=goal, prev=prev, changes=changes, actor_type=actor_type,
                 actor_id=actor_id)
    publish(session, "goal:updated", {"goal": goal_view(session, goal), "changes": sorted(changes)},
            space_id=goal.space_id, actor_type=actor_type, actor_id=actor_id)


def event(session: Session, ctx: TeamContext, goal: tm.TeamGoal, reason: str) -> None:
    """记一个事件原因，引擎下一次 tick 开轮（goal_engine.mark_event）。"""
    engine = ctx.services.get("goal_engine")
    if engine is not None:
        engine.mark_event(session, goal, reason)


def add_timeline(session: Session, goal: tm.TeamGoal, *, kind: str, author_type: str, author_id: str,
                 event: str = "", content: str = "", run_id: str | None = None) -> tm.TeamGoalUpdate:
    row = tm.TeamGoalUpdate(
        id=new_id("tgup"), goal_id=goal.id, space_id=goal.space_id, kind=kind, author_type=author_type,
        author_id=author_id or "", run_id=run_id, content=content, event=event, created_at=iso())
    session.add(row)
    session.flush()
    publish(session, "goal_update:created", {"goal_id": goal.id, "update": update_view(session, row)},
            space_id=goal.space_id, actor_type=author_type, actor_id=author_id)
    return row


def add_ledger(session: Session, goal: tm.TeamGoal, kind: str, *, author_type: str, author_id: str,
               iteration_id: str | None = None, **fields: Any) -> tm.TeamGoalLedgerEntry:
    now = iso()
    row = tm.TeamGoalLedgerEntry(
        id=new_id("tgl"), goal_id=goal.id, space_id=goal.space_id, kind=kind,
        title=str(fields.get("title") or "")[:512], detail=str(fields.get("detail") or ""),
        status=str(fields.get("status") or ""), parent_id=fields.get("parent_id"),
        position=float(fields.get("position") or 0), options_json=list(fields.get("options") or []),
        default_choice=str(fields.get("default") or ""), answer="", iteration_id=iteration_id,
        author_type=author_type, author_id=author_id or "", created_at=now, updated_at=now)
    session.add(row)
    session.flush()
    return row


def _publish_ledger(session: Session, goal: tm.TeamGoal, rows: list[tm.TeamGoalLedgerEntry], *, actor_type: str,
                    actor_id: str) -> None:
    if rows:
        publish(session, "goal_ledger:updated", {"goal_id": goal.id, "entries": [ledger_view(session, r) for r in rows]},
                space_id=goal.space_id, actor_type=actor_type, actor_id=actor_id)


def create_goal(session: Session, ctx: TeamContext, *, space_id: str, actor_type: str, actor_id: str,
                proposer_id: str, body: dict[str, Any], status: str | None = None,
                start: bool = True) -> tm.TeamGoal:
    """新建目标（人、负责人拆子目标、模板安装共用）。带检查 → running，否则 drafting（负责人起草判据）。

    根目标必须有额度上限；子目标可以不给（吃上级的）。``start=False``（模板安装）时不叫负责人起草，等人确认判据。"""
    fields = _settings(session, space_id, proposer_id, body, create=True)
    fields.update(_contract(session, space_id, body, create=True))
    owner_type, owner_id = body.get("owner_type"), body.get("owner_id")
    _check_owner(session, space_id, owner_type, owner_id, proposer_id)
    parent_id = body.get("parent_id") or None
    parent = get_goal(session, str(parent_id), space_id) if parent_id else None
    if parent is None and not fields["token_budget"]:
        raise _bad("a goal needs a token budget (token_budget)", "team_goal_budget_required")
    checks = _parse_checks(session, space_id, body.get("checks"))
    status = status or ("running" if checks else "drafting")
    now = iso()
    goal = tm.TeamGoal(
        id=new_id("tgoal"), space_id=space_id, parent_id=parent.id if parent else None, owner_type=owner_type,
        owner_id=owner_id, proposer_id=proposer_id, created_by_type=actor_type, created_by_id=actor_id, status=status,
        verifier_confirmed_at=now if status == "running" and actor_type == ACTOR_MEMBER else None,
        verifier_confirmed_by=actor_id if status == "running" and actor_type == ACTOR_MEMBER else None,
        ladder_level=0, no_progress=0, best_passed=0, idle_level=0, pending_reasons_json=[], revision=1,
        contract_version=1, created_at=now, updated_at=now, **fields)
    session.add(goal)
    session.flush()
    _add_checks(session, goal, checks)
    _record_contract(session, goal, [], actor_type=actor_type, actor_id=actor_id)
    publish(session, "goal:created", {"goal": goal_view(session, goal)}, space_id=space_id, actor_type=actor_type,
            actor_id=actor_id)
    ctx.bus.emit(session, "goal.created", goal=goal, actor_type=actor_type, actor_id=actor_id)
    if start:
        event(session, ctx, goal, "created")
    return goal


def update_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, body: dict[str, Any], *, actor_id: str) -> None:
    unknown = set(body) - set(PATCHABLE)
    if unknown:
        raise _bad(f"unknown fields: {', '.join(sorted(unknown))}")
    values = _settings(session, goal.space_id, goal.proposer_id, body, create=False)
    values.update(_contract(session, goal.space_id, body, create=False))
    if "token_budget" in values and values["token_budget"] is None and goal.parent_id is None:
        raise _bad("a goal needs a token budget (token_budget)", "team_goal_budget_required")
    if "token_budget" in values and values["token_budget"] != goal.token_budget:
        values["budget_warned_at"] = None
    if "owner_type" in body or "owner_id" in body:
        owner = (body.get("owner_type", goal.owner_type), body.get("owner_id", goal.owner_id))
        if owner != (goal.owner_type, goal.owner_id):
            _check_owner(session, goal.space_id, owner[0], owner[1], goal.proposer_id)
        values["owner_type"], values["owner_id"] = owner
    prev = _snapshot(goal)
    changes = _assign(goal, values)
    contract_changed(session, ctx, goal, {k for k, col in VERSIONED_COLUMNS.items() if col in changes},
                     actor_type=ACTOR_MEMBER, actor_id=actor_id)
    if goal.contract_version != prev["contract_version"]:
        changes.add("contract_version")
    _save(session, ctx, goal, prev, changes, actor_type=ACTOR_MEMBER, actor_id=actor_id)


def transition(session: Session, ctx: TeamContext, goal: tm.TeamGoal, status: str, *, allowed: tuple[str, ...],
               event: str, actor_type: str, actor_id: str, content: str = "", run_id: str | None = None,
               **extra: Any) -> None:
    """改状态：先锁行再校验起点（并发的两次确认 / 取消只有一次能过）、记一条 system 时间线、发 goal:updated / goal.updated。
    改到已达成 / 已取消时，排队中的目标运行一并作废。"""
    session.flush()
    session.refresh(goal, with_for_update=True)
    if goal.status not in allowed:
        raise TeamConflict(f"goal is {goal.status}; this needs it to be {' or '.join(allowed)}",
                           "team_goal_status_invalid", data={"status": goal.status})
    prev = _snapshot(goal)
    changes = _assign(goal, {"status": status, **extra})
    add_timeline(session, goal, kind="system", author_type=actor_type, author_id=actor_id, event=event,
                 content=content, run_id=run_id)
    _save(session, ctx, goal, prev, changes, actor_type=actor_type, actor_id=actor_id)
    if status in CLOSED:
        cancel_queued_goal_runs(session, ctx, goal)


def add_comment(session: Session, ctx: TeamContext, goal: tm.TeamGoal, content: Any, *, user_id: str
                ) -> tm.TeamGoalUpdate:
    text = str(content or "").strip()
    if not text:
        raise _bad("content is required")
    row = add_timeline(session, goal, kind="comment", author_type=ACTOR_MEMBER, author_id=user_id, content=text)
    ctx.bus.emit(session, "goal.commented", goal=goal, update=row, actor_type=ACTOR_MEMBER, actor_id=user_id)
    if goal.paused_at and goal.pause_reason in ("question", "escalated"):
        # 员工停下来问的、阶梯走完找人的，这条留言就是回答
        _unpause(session, ctx, goal, actor_id=user_id, content=text)
        return row
    if goal.status in OPEN:
        event(session, ctx, goal, "comment")
    return row


def answer_decision(session: Session, ctx: TeamContext, row: tm.TeamGoalLedgerEntry, answer: Any, *,
                    user_id: str) -> tm.TeamGoalLedgerEntry:
    text = str(answer or "").strip()
    if not text:
        raise _bad("answer is required")
    if row.kind != "decision":
        raise _bad("only decisions can be answered", "team_goal_ledger_invalid")
    goal = get_goal(session, row.goal_id)
    row.status, row.answer, row.answered_by, row.answered_at, row.updated_at = "resolved", text[:4000], user_id, \
        iso(), iso()
    add_timeline(session, goal, kind="system", author_type=ACTOR_MEMBER, author_id=user_id, event="decision_answered",
                 content=f"{row.title}: {text}")
    _publish_ledger(session, goal, [row], actor_type=ACTOR_MEMBER, actor_id=user_id)
    if goal.status in OPEN:
        event(session, ctx, goal, "decision_answered")
    return row


def _checks_changed(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_type: str, actor_id: str) -> None:
    """判据的定义变了（检查的增删改）：委托单出新版本。"""
    prev = _snapshot(goal)
    contract_changed(session, ctx, goal, {"checks"}, actor_type=actor_type, actor_id=actor_id)
    _save(session, ctx, goal, prev, {"checks", "contract_version"}, actor_type=actor_type, actor_id=actor_id)


def delete_goal(session: Session, ctx: TeamContext, goal: tm.TeamGoal, *, actor_type: str, actor_id: str) -> None:
    """删目标：子目标变顶层、任务摘掉目标，连同判据、迭代、账本、时间线一起删。"""
    from awb_cp.team.issues import issue_view

    cancel_queued_goal_runs(session, ctx, goal)
    for child in list(session.scalars(select(tm.TeamGoal).where(tm.TeamGoal.parent_id == goal.id))):
        prev = _snapshot(child)
        _save(session, ctx, child, prev, _assign(child, {"parent_id": None}), actor_type=actor_type,
              actor_id=actor_id)
    now = iso()
    for issue in list(session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.goal_id == goal.id))):
        issue.goal_id = None
        issue.revision = int(issue.revision) + 1
        issue.updated_at = now
        publish(session, "issue:updated", {"issue": issue_view(session, issue), "issue_revision": int(issue.revision),
                                           "changes": ["goal_id"]},
                space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
    _drop_checks(session, goal.id)
    for model in (tm.TeamGoalIteration, tm.TeamGoalLedgerEntry, tm.TeamGoalUpdate, tm.TeamGoalContractVersion):
        session.execute(delete(model).where(model.goal_id == goal.id))
    for mr in session.scalars(select(tm.TeamMergeRequest).where(tm.TeamMergeRequest.goal_id == goal.id)):
        mr.goal_id = None
    space_id, goal_id = goal.space_id, goal.id
    session.delete(goal)
    publish(session, "goal:deleted", {"goal_id": goal_id}, space_id=space_id, actor_type=actor_type,
            actor_id=actor_id)


# ---------------------------------------------------------------------------
# 任务挂目标（issues.create_issue / update_issue 写入前调）
# ---------------------------------------------------------------------------


def attach_issue_goal(session: Session, issue: tm.TeamIssue, f: dict[str, Any], *, is_create: bool,
                      actor_type: str, actor_id: str, run_id: str | None = None) -> bool:
    """从 ``f`` 取走 ``goal_id`` 并定下任务所属目标，返回 ``issue.goal_id`` 是否变了。

    显式 ``goal_id`` 优先（``null`` = 不挂）；新建时否则继承父任务的目标，再否则数字员工在带目标的运行里建的挂上
    运行的目标。自动挂不挂到已关闭的目标；数字员工给暂停中的目标建任务 → ``goal_paused``。"""
    explicit = "goal_id" in f
    goal_id = f.pop("goal_id", None) or None
    if explicit:
        goal = get_goal(session, str(goal_id), issue.space_id) if goal_id else None
    elif is_create:
        parent = session.get(tm.TeamIssue, f.get("parent_id") or "") if f.get("parent_id") else None
        source = parent.goal_id if parent is not None and parent.space_id == issue.space_id else None
        if source is None and actor_type == ACTOR_EMPLOYEE and run_id:
            run = session.get(tm.TeamRun, run_id)
            source = run.goal_id if run is not None else None
        goal = session.get(tm.TeamGoal, source) if source else None
        if goal is not None and (goal.space_id != issue.space_id or goal.status in CLOSED):
            goal = None
    else:
        return False
    if goal is not None and is_create and actor_type == ACTOR_EMPLOYEE and paused_goal_for(session, goal.id):
        raise TeamConflict(f"goal {goal.title!r} is paused; stop and wait for a human", "goal_paused",
                           data={"goal_id": goal.id})
    new = goal.id if goal is not None else None
    if new == issue.goal_id:
        return False
    issue.goal_id = new
    return True


# ---------------------------------------------------------------------------
# 账本（员工写）
# ---------------------------------------------------------------------------


def current_iteration(session: Session, goal_id: str) -> tm.TeamGoalIteration | None:
    I = tm.TeamGoalIteration
    return session.scalar(select(I).where(I.goal_id == goal_id).order_by(I.seq.desc()).limit(1))


def _ledger_entry(session: Session, goal: tm.TeamGoal, entry_id: Any, kind: str) -> tm.TeamGoalLedgerEntry:
    row = session.get(tm.TeamGoalLedgerEntry, str(entry_id or ""))
    if row is None or row.goal_id != goal.id or row.kind != kind:
        raise TeamNotFound(f"{kind} {entry_id} not found on this goal", "team_goal_ledger_not_found")
    return row


def _item(raw: Any, field: str) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise _bad(f"each item of {field} must be an object", "team_goal_ledger_invalid")
    return raw


def ledger_update(session: Session, goal: tm.TeamGoal, args: dict[str, Any], *, author_type: str,
                  author_id: str) -> list[tm.TeamGoalLedgerEntry]:
    """员工写账本：改 / 加里程碑、记尝试、加 / 删事实、记待定决策（必须带默认）、写第二意见。返回动过的行。"""
    it = current_iteration(session, goal.id)
    it_id = it.id if it is not None and it.phase != "done" else None
    touched: list[tm.TeamGoalLedgerEntry] = []
    now = iso()
    base = float(session.scalar(select(func.max(tm.TeamGoalLedgerEntry.position)).where(
        tm.TeamGoalLedgerEntry.goal_id == goal.id, tm.TeamGoalLedgerEntry.kind == "milestone")) or 0)
    for raw in args.get("milestones") or []:
        m = _item(raw, "milestones")
        status = m.get("status")
        if status is not None and status not in MILESTONE_STATES:
            raise _bad(f"milestone status must be one of {', '.join(MILESTONE_STATES)}", "team_goal_ledger_invalid")
        parent = m.get("parent_id")
        if parent:
            _ledger_entry(session, goal, parent, "milestone")
        if m.get("id"):
            row = _ledger_entry(session, goal, m["id"], "milestone")
            if "title" in m and str(m["title"] or "").strip():
                row.title = str(m["title"]).strip()[:512]
            if "detail" in m:
                row.detail = str(m["detail"] or "")
            if status is not None:
                row.status = status
            if "parent_id" in m:
                row.parent_id = parent or None
            row.updated_at, row.iteration_id = now, it_id or row.iteration_id
        else:
            if not str(m.get("title") or "").strip():
                raise _bad("a new milestone needs a title", "team_goal_ledger_invalid")
            base += 1
            row = add_ledger(session, goal, "milestone", author_type=author_type, author_id=author_id,
                             iteration_id=it_id, title=m["title"], detail=m.get("detail"), status=status or "todo",
                             parent_id=parent or None, position=base)
        touched.append(row)
    for raw in args.get("attempts") or []:
        a = _item(raw, "attempts")
        if a.get("result") not in ATTEMPT_RESULTS or not str(a.get("title") or "").strip():
            raise _bad(f"each attempt needs a title and a result ({', '.join(ATTEMPT_RESULTS)})",
                       "team_goal_ledger_invalid")
        touched.append(add_ledger(session, goal, "attempt", author_type=author_type, author_id=author_id,
                                  iteration_id=it_id, title=a["title"], detail=a.get("detail"), status=a["result"]))
    for raw in args.get("facts") or []:
        fact = str(raw or "").strip()
        if fact:
            touched.append(add_ledger(session, goal, "fact", author_type=author_type, author_id=author_id,
                                      iteration_id=it_id, title=fact))
    for fid in args.get("remove_fact_ids") or []:
        session.delete(_ledger_entry(session, goal, fid, "fact"))
    for raw in args.get("decisions") or []:
        d = _item(raw, "decisions")
        if not str(d.get("title") or "").strip() or not str(d.get("default") or "").strip():
            raise _bad("each decision needs a title and the default you will follow until a human answers",
                       "team_goal_ledger_invalid")
        touched.append(add_ledger(session, goal, "decision", author_type=author_type, author_id=author_id,
                                  iteration_id=it_id, title=d["title"], detail=d.get("detail"), status="open",
                                  options=[str(o)[:500] for o in d.get("options") or []][:10], default=d["default"]))
    if str(args.get("consult") or "").strip():
        touched.append(add_ledger(session, goal, "consult", author_type=author_type, author_id=author_id,
                                  iteration_id=it_id, title="Second opinion", detail=args["consult"]))
    session.flush()
    _publish_ledger(session, goal, touched, actor_type=author_type, actor_id=author_id)
    return touched


# ---------------------------------------------------------------------------
# 数字员工工具（category goal）
# ---------------------------------------------------------------------------


def on_owner_side(session: Session, goal: tm.TeamGoal, employee_id: str) -> bool:
    """负责人一方：负责人是这名数字员工，或负责小队的 leader / 成员。"""
    if goal.owner_type == ACTOR_EMPLOYEE:
        return goal.owner_id == employee_id
    squad = session.get(tm.TeamSquad, goal.owner_id)
    if squad is None:
        return False
    return squad.leader_id == employee_id or \
        session.get(tm.TeamSquadMember, (squad.id, ACTOR_EMPLOYEE, employee_id)) is not None


def _tool_goal(session: Session, ident: RunIdentity, ref: Any, *, owner_only: bool) -> tm.TeamGoal:
    goal_id = str(ref or "").strip() or ident.goal_id
    if not goal_id:
        raise TeamError("goal_id is required (this run has no goal)", "INVALID_ARGS")
    goal = get_goal(session, goal_id, ident.space_id)
    if on_owner_side(session, goal, ident.employee_id) or (not owner_only and goal.id == ident.goal_id):
        return goal
    raise TeamForbidden("you can only " + ("do this on goals you or your squad own" if owner_only else
                        "work on goals you or your squad own, or the goal of your current run"),
                        "team_goal_forbidden")


_METRIC = {"type": "object", "description": "Read a number from the output: the first capture group of the last "
           "match of `pattern`; the check passes only if it meets `comparator` `target`",
           "properties": {"pattern": {"type": "string"}, "comparator": {"type": "string", "enum": list(COMPARATORS)},
                          "target": {"type": "number"}, "unit": {"type": "string"}},
           "required": ["pattern", "target"], "additionalProperties": False}
_CHECK_ITEM = {"type": "object", "properties": {
    "kind": {"type": "string", "enum": list(CHECK_KINDS)}, "name": {"type": "string"},
    "command": {"type": "string", "description": "command checks: run with sh -c in a clean copy of the project's "
                                                 "default branch; exit code 0 = pass"},
    "project_id": {"type": "string", "description": "command checks: the project to run it in"},
    "timeout_seconds": {"type": "integer"}, "metric": _METRIC,
    "protects": {"type": "array", "items": {"type": "string"},
                 "description": "Files this check reads (tests, fixtures, thresholds), as globs; nobody may change "
                                "them while the goal runs"}},
    "required": ["kind", "name"], "additionalProperties": False}
_MILESTONE = {"type": "object", "properties": {
    "id": {"type": "string", "description": "Existing milestone to change; leave out to add one"},
    "title": {"type": "string"}, "detail": {"type": "string"},
    "status": {"type": "string", "enum": list(MILESTONE_STATES)}, "parent_id": {"type": "string"}},
    "additionalProperties": False}


def register_tools(ctx: TeamContext) -> None:
    p = tl._p  # noqa: SLF001
    goal_ref = p("string", "Goal id; defaults to the goal of your current run")

    def tool(name: str, description: str, props: dict[str, Any], required: tuple[str, ...] = ()) -> Any:
        schema: dict[str, Any] = {"type": "object", "properties": props, "additionalProperties": False}
        if required:
            schema["required"] = list(required)

        def deco(fn: Any) -> Any:
            ctx.tools.register(name, category="goal", description=description, input_schema=schema)(
                tl._checked(schema, fn))  # noqa: SLF001
            return fn

        return deco

    def me(ident: RunIdentity) -> dict[str, Any]:
        return {"actor_type": ACTOR_EMPLOYEE, "actor_id": ident.employee_id}

    @tool("goal_list", "Goals you can work on: owned by you or a squad you lead / belong to, plus the goal of your "
          "current run.", {"status": p("string", "Statuses, comma-separated (drafting, running, verified, achieved, "
                                                 "cancelled)")})
    def goal_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        G, S, SM = tm.TeamGoal, tm.TeamSquad, tm.TeamSquadMember
        squads = select(S.id).where(S.space_id == ident.space_id, or_(
            S.leader_id == ident.employee_id,
            S.id.in_(select(SM.squad_id).where(SM.member_type == ACTOR_EMPLOYEE, SM.member_id == ident.employee_id))))
        conds = [G.space_id == ident.space_id, or_(
            (G.owner_type == ACTOR_EMPLOYEE) & (G.owner_id == ident.employee_id),
            (G.owner_type == ACTOR_SQUAD) & G.owner_id.in_(squads), G.id == (ident.goal_id or ""))]
        if statuses := [s.strip() for s in str(args.get("status") or "").split(",") if s.strip()]:
            conds.append(G.status.in_(statuses))
        return {"goals": goal_views(session, list(session.scalars(select(G).where(*conds).order_by(G.created_at))))}

    @tool("goal_get", "One goal: the verifier (checks with their latest results), iterations, the work ledger, what "
          "the goal is waiting for, usage, the issue tree, sub-goals and the timeline.", {"goal_id": goal_ref})
    def goal_get(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return goal_detail(session, _tool_goal(session, ident, args.get("goal_id"), owner_only=False))

    @tool("goal_verifier_propose", "While the goal is drafting: propose its verifier (the checks that decide when it "
          "is done) and draft the contract and first milestones, for the proposer to confirm. Prefer command checks "
          "the platform can run; add a metric when progress is a number. Replaces all checks.", {
              "goal_id": goal_ref,
              "checks": p("array", "At least one", items=_CHECK_ITEM),
              "milestones": p("array", "Initial milestones of the plan", items=_MILESTONE),
              "scope": p("string", "What is in scope (and what is not)"),
              "scope_project_ids": p("array", "Projects in scope", items={"type": "string"}),
              "constraints": p("string", "Rules to follow that the platform cannot check"),
              "protected_paths": p("array", "Other files that must not change (globs relative to the repo root; a "
                                            "trailing / covers a directory)", items={"type": "string"})},
          ("checks",))
    def goal_verifier_propose(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        if goal.status != "drafting":
            raise TeamConflict(f"goal is {goal.status}; a verifier can only be proposed while drafting",
                               "team_goal_status_invalid", data={"status": goal.status})
        checks = _parse_checks(session, goal.space_id, args["checks"])
        if not checks:
            raise _bad("propose at least one check", "team_goal_verifier_required")
        prev = _snapshot(goal)
        _drop_checks(session, goal.id)
        _add_checks(session, goal, checks)
        values = _contract(session, goal.space_id, args, create=False, only=DRAFTABLE)
        changes = _assign(goal, values)
        changed = {"checks"} | {k for k, col in CONTRACT_COLUMNS.items() if col in changes}
        goal.contract_version = int(goal.contract_version or 1) + 1
        _record_contract(session, goal, sorted(changed), **me(ident))
        changes |= changed | {"contract_version"}
        if args.get("milestones"):
            ledger_update(session, goal, {"milestones": args["milestones"]}, **{
                "author_type": ACTOR_EMPLOYEE, "author_id": ident.employee_id})
        summary = "\n".join(f"- {c['name']}" + (f": `{c['command']}`" if c.get("command") else " (manual)")
                            for c in checks)
        add_timeline(session, goal, kind="system", author_type=ACTOR_EMPLOYEE, author_id=ident.employee_id,
                     event="verifier_proposed", content=summary, run_id=ident.run_id)
        inbox = ctx_.services.get("inbox")
        if inbox is not None:
            inbox.notify(session, space_id=goal.space_id, recipient_id=goal.proposer_id,
                         type="goal_verifier_proposed", severity="action_required",
                         title=f"Confirm how goal \"{goal.title}\" will be judged done", body=summary[:2000],
                         actor_type=ACTOR_EMPLOYEE, actor_id=ident.employee_id, details={"goal_id": goal.id})
        _save(session, ctx_, goal, prev, changes, **me(ident))
        return {**goal_view(session, goal), "message": "Verifier proposed. Work starts once the proposer confirms it; "
                                                       "end this run now."}

    @tool("goal_ledger_update", "Update the goal's work ledger, your memory across iterations. Call it once every "
          "iteration: mark milestones, record what you tried and how it went, add facts you learned, and record "
          "decisions you would like a human to make — always with the default you follow until they answer.", {
              "goal_id": goal_ref,
              "milestones": p("array", "Milestones to change (by id) or add", items=_MILESTONE),
              "attempts": p("array", "What you tried this iteration", items={"type": "object", "properties": {
                  "title": {"type": "string"}, "result": {"type": "string", "enum": list(ATTEMPT_RESULTS)},
                  "detail": {"type": "string", "description": "Why it worked or failed"}},
                  "required": ["title", "result"], "additionalProperties": False}),
              "facts": p("array", "Facts and pitfalls worth remembering", items={"type": "string"}),
              "remove_fact_ids": p("array", "Facts that are no longer true", items={"type": "string"}),
              "decisions": p("array", "Non-blocking decisions for the proposer", items={"type": "object",
                             "properties": {"title": {"type": "string"}, "options": {"type": "array",
                                            "items": {"type": "string"}}, "default": {"type": "string"},
                                            "detail": {"type": "string"}},
                             "required": ["title", "default"], "additionalProperties": False}),
              "consult": p("string", "Only when you were asked for a second opinion: your advice to the owner")})
    def goal_ledger_update(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=False)
        if goal.status in CLOSED:
            raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
        rows = ledger_update(session, goal, args, author_type=ACTOR_EMPLOYEE, author_id=ident.employee_id)
        decisions = [r for r in rows if r.kind == "decision"]
        if decisions:
            inbox = ctx_.services.get("inbox")
            if inbox is not None:
                inbox.notify(session, space_id=goal.space_id, recipient_id=goal.proposer_id, type="goal_decision",
                             severity="info", title=f"Goal \"{goal.title}\": open decisions (work goes on with the "
                                                    "defaults)",
                             body="\n".join(f"- {d.title} → default: {d.default_choice}" for d in decisions),
                             actor_type=ACTOR_EMPLOYEE, actor_id=ident.employee_id, details={"goal_id": goal.id})
        return {"entries": [ledger_view(session, r) for r in rows]}

    @tool("goal_question_ask", "Stop the goal and ask the proposer. Only for something you cannot undo, or something "
          "outside the goal's scope or constraints. Everything else goes into goal_ledger_update as a decision with a "
          "default, and you keep working. The goal is paused until the proposer answers; end your run right after.", {
              "goal_id": goal_ref, "question": p("string", "The question, with the options you see")},
          ("question",))
    def goal_question_ask(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=False)
        question = str(args["question"]).strip()
        if not question:
            raise TeamError("question is required", "INVALID_ARGS")
        if goal.status in CLOSED:
            raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
        employee = session.get(tm.TeamEmployee, ident.employee_id)
        paused = pause_goal(session, ctx_, goal, "question",
                            {"question": question[:4000], "run_id": ident.run_id, "employee_id": ident.employee_id,
                             "employee_name": employee.name if employee else ""}, **me(ident))
        if not paused:
            return {"paused": bool(goal.paused_at),
                    "message": "The goal is already paused; your question was not sent. Stop now and wait."}
        return {"paused": True, "message": "Question sent to the proposer and the goal is paused. Stop working now; "
                                           "you will be woken with the answer."}

    @tool("goal_escalate", "Only when the platform asks you to (the last step of the escalation ladder): hand the "
          "goal to the proposer with a decision packet. The goal is paused until they answer.", {
              "goal_id": goal_ref, "summary": p("string", "Where the goal stands"),
              "tried": p("string", "What was tried and why it did not work"),
              "options": p("array", "2–3 ways forward", items={"type": "string"}),
              "recommendation": p("string", "Which option you recommend and why"),
              "partial": p("string", "What can be delivered now, if anything")},
          ("summary", "tried", "options", "recommendation"))
    def goal_escalate(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        if goal.status != "running":
            raise TeamConflict(f"goal is {goal.status}", "team_goal_status_invalid", data={"status": goal.status})
        options = [str(o).strip()[:500] for o in args["options"] if str(o).strip()][:5]
        detail = {"summary": str(args["summary"])[:4000], "tried": str(args["tried"])[:8000], "options": options,
                  "recommendation": str(args["recommendation"])[:4000], "partial": str(args.get("partial") or "")[:4000],
                  "run_id": ident.run_id}
        it = current_iteration(session, goal.id)
        add_ledger(session, goal, "decision", author_type=ACTOR_EMPLOYEE, author_id=ident.employee_id,
                   iteration_id=it.id if it else None, title=detail["summary"], detail=detail["tried"],
                   status="open", options=options, default=detail["recommendation"])
        pause_goal(session, ctx_, goal, "escalated", detail, **me(ident))
        return {"paused": True, "message": "Decision packet sent; the goal is paused. End your run now."}

    @tool("goal_checks_run", "Ask the platform to run the goal's command checks now (each in a clean copy of its "
          "project's default branch). Results arrive in a while; read them with goal_get. The platform also runs "
          "them by itself at the end of every iteration.", {"goal_id": goal_ref})
    def goal_checks_run(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=False)
        return {"requested": request_checks(session, ctx_, goal, "manual", **me(ident))}

    @tool("goal_create", "Split part of a goal you own into a sub-goal for another digital employee or squad. Give it "
          "its own checks (part of yours, or narrower ones). It starts running at once, keeps the proposer, and when "
          "its checks pass it comes back to you to accept with goal_accept_sub.", {
              "parent_id": p("string", "Parent goal id (must be yours)"), "title": p("string", "Title"),
              "description": p("string", "Description"),
              "checks": p("array", "At least one", items=_CHECK_ITEM),
              "owner": p("string", "Digital employee or squad (id or name)"),
              "token_budget": p(["integer", "null"], "Its share of the parent's budget; leave out to share the "
                                                     "parent's"),
              "due_date": p(["string", "null"], "YYYY-MM-DD")},
          ("parent_id", "title", "checks", "owner"))
    def goal_create(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        parent = _tool_goal(session, ident, args["parent_id"], owner_only=True)
        if parent.status != "running":
            raise TeamConflict(f"parent goal is {parent.status}; sub-goals can only be added to a running goal",
                               "team_goal_status_invalid", data={"status": parent.status})
        if not args.get("checks"):
            raise _bad("a sub-goal needs at least one check", "team_goal_verifier_required")
        budget = args.get("token_budget")
        if budget is not None:
            limit = effective_budget(session, parent)
            if limit is not None and budget > limit["limit"] - limit["used"]:
                raise _bad(f"token_budget is more than what is left of the parent's ({limit['limit'] - limit['used']})",
                           "team_goal_budget_exceeded")
        owner_type, owner_id = tl._resolve_actor(session, ident.space_id, args["owner"])  # noqa: SLF001
        goal = create_goal(session, ctx_, space_id=ident.space_id, proposer_id=parent.proposer_id, status="running",
                           body={**{k: args[k] for k in ("title", "description", "checks", "due_date", "token_budget")
                                    if k in args},
                                 "owner_type": owner_type, "owner_id": owner_id, "parent_id": parent.id,
                                 "stall_threshold": int(parent.stall_threshold), "merge_policy": parent.merge_policy},
                           **me(ident))
        return goal_view(session, goal)

    @tool("goal_accept_sub", "Accept a sub-goal of yours whose checks all passed (it becomes achieved), or send it "
          "back with what is still missing.", {
              "goal_id": p("string", "The sub-goal"), "accept": p("boolean", "true = achieved, false = send back"),
              "content": p("string", "Why; required when sending back")},
          ("goal_id", "accept"))
    def goal_accept_sub(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        sub = get_goal(session, str(args["goal_id"]), ident.space_id)
        parent = session.get(tm.TeamGoal, sub.parent_id) if sub.parent_id else None
        if parent is None or not on_owner_side(session, parent, ident.employee_id):
            raise TeamForbidden("you can only accept sub-goals of goals you own", "team_goal_forbidden")
        content = str(args.get("content") or "").strip()
        if args["accept"]:
            transition(session, ctx_, sub, "achieved", allowed=("verified",), event="sub_goal_accepted",
                       content=content, run_id=ident.run_id, achieved_at=iso(), **me(ident))
        else:
            if not content:
                raise _bad("say what is still missing (content)")
            transition(session, ctx_, sub, "running", allowed=("verified",), event="sub_goal_returned",
                       content=content, run_id=ident.run_id, verified_at=None, **me(ident))
            event(session, ctx_, sub, "reopened")
        return goal_view(session, sub)

    @tool("goal_submit", "Only for goals without command checks: tell the platform the work is done, so the goal goes "
          "to the proposer's review. Goals with command checks go to review by themselves when every check passes.",
          {"goal_id": goal_ref, "content": p("string", "Why it is done")})
    def goal_submit(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        goal = _tool_goal(session, ident, args.get("goal_id"), owner_only=True)
        if any(c.kind == "command" for c in checks_of(session, [goal.id])[goal.id]):
            raise TeamConflict("this goal has command checks: it goes to review by itself when they all pass",
                               "team_goal_verified_by_checks")
        transition(session, ctx_, goal, "verified", allowed=("running",), event="verified",
                   content=str(args.get("content") or ""), run_id=ident.run_id, verified_at=iso(), **me(ident))
        return goal_view(session, goal)


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def _csv(value: str | None) -> list[str]:
    return [v.strip() for v in str(value or "").split(",") if v.strip()]


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.services["goals"] = sys.modules[__name__]
    register_tools(ctx)
    current_user = user_dependency(ctx)

    def managed(session: Session, goal_id: str, user: dict) -> tm.TeamGoal:
        goal, role = load_goal_for_user(session, goal_id, user["id"])
        _require_manager(goal, user["id"], role)
        return goal

    @router.get("/v1/spaces/{space_id}/goals")
    def list_goals(space_id: str, request: Request, user: dict = Depends(current_user)):
        G, q = tm.TeamGoal, request.query_params
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            conds: list[Any] = [G.space_id == space_id]
            if v := _csv(q.get("status")):
                conds.append(G.status.in_(v))
            if (parent := q.get("parent_id")) == "none":
                conds.append(G.parent_id.is_(None))
            elif parent:
                conds.append(G.parent_id == parent)
            if q.get("owner_type"):
                conds.append(G.owner_type == q["owner_type"])
            if q.get("owner_id"):
                conds.append(G.owner_id == q["owner_id"])
            if q.get("project_id"):
                conds.append(G.id.in_(select(tm.TeamIssue.goal_id).where(
                    tm.TeamIssue.space_id == space_id, tm.TeamIssue.project_id == q["project_id"])))
            rows = list(session.scalars(select(G).where(*conds).order_by(G.created_at.desc(), G.id)))
            return ok(goal_views(session, rows))

    @router.post("/v1/spaces/{space_id}/goals")
    def create_goal_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            goal = create_goal(session, ctx, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                               proposer_id=user["id"], body=body)
            return ok(goal_detail(session, goal))

    @router.get("/v1/goals/{goal_id}")
    def get_goal_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            return ok(goal_detail(session, goal))

    @router.patch("/v1/goals/{goal_id}")
    def update_goal_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            update_goal(session, ctx, goal, body, actor_id=user["id"])
            return ok(goal_view(session, goal))

    @router.delete("/v1/goals/{goal_id}")
    def delete_goal_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            delete_goal(session, ctx, managed(session, goal_id, user), actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"deleted": True})

    # ---- 状态 ----

    @router.post("/v1/goals/{goal_id}/confirm-verifier")
    def confirm_verifier_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            if user["id"] != goal.proposer_id:
                raise TeamForbidden("only the proposer can confirm the verifier", "team_goal_forbidden")
            _require_verifier(session, goal.id)
            if goal.parent_id is None and not goal.token_budget:
                raise _bad("set a token budget (token_budget) first", "team_goal_budget_required")
            transition(session, ctx, goal, "running", allowed=("drafting",), event="verifier_confirmed",
                       actor_type=ACTOR_MEMBER, actor_id=user["id"], verifier_confirmed_at=iso(),
                       verifier_confirmed_by=user["id"])
            event(session, ctx, goal, "verifier_confirmed")
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/achieve")
    def achieve_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            transition(session, ctx, goal, "achieved", allowed=("verified", "running"), event="achieved",
                       actor_type=ACTOR_MEMBER, actor_id=user["id"], achieved_at=iso(), achieved_by=user["id"])
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/reopen")
    def reopen_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            note = str(body.get("content") or "").strip()
            transition(session, ctx, goal, "running", allowed=("verified",), event="reopened", content=note,
                       actor_type=ACTOR_MEMBER, actor_id=user["id"], verified_at=None)
            if note:
                add_timeline(session, goal, kind="comment", author_type=ACTOR_MEMBER, author_id=user["id"],
                             content=note)
            event(session, ctx, goal, "reopened")
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/cancel")
    def cancel_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            transition(session, ctx, goal, "cancelled", allowed=("drafting", "running", "verified"),
                       event="cancelled", actor_type=ACTOR_MEMBER, actor_id=user["id"], cancelled_at=iso(),
                       cancelled_by=user["id"])
            return ok(goal_view(session, goal))

    @router.post("/v1/goals/{goal_id}/resume")
    def resume_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            resume_goal(session, ctx, goal, actor_id=user["id"], content=str(body.get("content") or "").strip())
            return ok(goal_view(session, goal))

    # ---- 判据 ----

    def managed_check(session: Session, check_id: str, user: dict) -> tuple[tm.TeamGoalCheck, tm.TeamGoal]:
        check = session.get(tm.TeamGoalCheck, check_id)
        if check is None:
            raise TeamNotFound("check not found", "team_goal_check_not_found")
        return check, managed(session, check.goal_id, user)

    @router.post("/v1/goals/{goal_id}/checks")
    def add_check_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            _add_checks(session, goal, [_check_fields(session, goal.space_id, body)])
            _checks_changed(session, ctx, goal, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(goal_detail(session, goal))

    @router.patch("/v1/goal-checks/{check_id}")
    def update_check_route(check_id: str, body: dict[str, Any] = Body(default_factory=dict),
                           user: dict = Depends(current_user)):
        with ctx.session() as session:
            check, goal = managed_check(session, check_id, user)
            confirmed = body.pop("confirmed", None)
            fields = _check_fields(session, goal.space_id, body, kind=check.kind) if body else {}
            if any(getattr(check, k) != v for k, v in fields.items()):
                for k, v in fields.items():
                    setattr(check, k, v)
                check.state, check.exit_code, check.output, check.ref, check.checked_at = "pending", None, "", "", None
                check.metric_value, check.best_metric, check.updated_at = None, None, iso()
                _checks_changed(session, ctx, goal, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            if confirmed is not None:
                if check.kind != "manual" or not isinstance(confirmed, bool):
                    raise _bad("only manual checks can be confirmed, with confirmed: true|false",
                               "team_goal_check_invalid")
                check.state = "passed" if confirmed else "pending"
                check.confirmed_by, check.confirmed_at = (user["id"], iso()) if confirmed else (None, None)
                check.updated_at = iso()
                publish(session, "goal_check:updated", {"goal_id": goal.id, "check": check_view(session, check)},
                        space_id=goal.space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
                _save(session, ctx, goal, _snapshot(goal), {"checks"}, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(check_view(session, check))

    @router.delete("/v1/goal-checks/{check_id}")
    def delete_check_route(check_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            check, goal = managed_check(session, check_id, user)
            if goal.status != "drafting" and check_count(session, goal.id) <= 1:
                raise _bad("the goal needs at least one check in its verifier", "team_goal_verifier_required")
            session.execute(delete(tm.TeamGoalCheckResult).where(tm.TeamGoalCheckResult.check_id == check.id))
            session.delete(check)
            session.flush()
            _checks_changed(session, ctx, goal, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(goal_detail(session, goal))

    @router.post("/v1/goals/{goal_id}/run-checks")
    def run_checks_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal = managed(session, goal_id, user)
            if not request_checks(session, ctx, goal, "manual", actor_type=ACTOR_MEMBER, actor_id=user["id"]):
                raise _bad("this goal has no command checks", "team_goal_no_command_checks")
            return ok(goal_view(session, goal))

    @router.get("/v1/goals/{goal_id}/contract-versions")
    def contract_versions_route(goal_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            return ok(contract_versions(session, goal))

    # ---- 留言、决策 ----

    @router.post("/v1/goals/{goal_id}/comments")
    def comment_route(goal_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        with ctx.session() as session:
            goal, _ = load_goal_for_user(session, goal_id, user["id"])
            return ok(update_view(session, add_comment(session, ctx, goal, body.get("content"), user_id=user["id"])))

    @router.post("/v1/goal-ledger/{entry_id}/answer")
    def answer_route(entry_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = session.get(tm.TeamGoalLedgerEntry, entry_id)
            if row is None:
                raise TeamNotFound("ledger entry not found", "team_goal_ledger_not_found")
            load_goal_for_user(session, row.goal_id, user["id"])
            return ok(ledger_view(session, answer_decision(session, ctx, row, body.get("answer"), user_id=user["id"])))
