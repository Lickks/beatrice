"""目标完成条件里的命令型检查：平台以负责人（小队是 leader）的身份，在它归属节点上跑（节点 ``team_goal_check``）。

- 什么时候跑：负责人 ``goal_submit``（purpose=submit）、人点「立即复核」或员工 ``goal_checks_run``（purpose=manual）。
  goals.request_checks 只打标记 ``checks_requested_at``，这里另起线程跑，不占后台任务线程（一条命令可以跑几十分钟）
- 在哪跑：检查所属项目的主资源。awb + git → 远端默认分支（或资源指定的 ref）的干净副本；ssh → 远程机项目目录；
  awb 其它来源 → 员工工位里那份项目目录原地跑
- 跑完：submit 全过 → 目标进 in_review（照旧推提出人「待确认」）；有没过的 → 目标留在 active，推提出人一条提醒，
  唤醒负责人带上没过的检查和输出末尾；manual 只记时间线
"""

from __future__ import annotations

import logging
import threading
from typing import Any, Callable

from fastapi import APIRouter
from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import ACTOR_SYSTEM, TeamContext, TeamError, iso, publish

log = logging.getLogger("awb.cp.team.goal_checks")

OUTPUT_MAX = 16384
NODE_GRACE_SECONDS = 60


def check_params(session: Session, check: tm.TeamGoalCheck, employee_id: str) -> dict[str, Any]:
    """一条命令型检查发给节点的参数；项目没有能跑的资源时 TeamError。"""
    from awb_cp.team.projects import project_resources, resource_execution
    from awb_cp.team.vcs import space_gitlab_hosts

    resources = project_resources(session, check.project_id or "") if check.project_id else []
    primary = next((r for r in resources if r.kind == "awb"), None) or next(
        (r for r in resources if r.kind == "ssh"), None)
    if primary is None:
        raise TeamError("the check's project has no AWB or SSH resource to run in", "team_goal_check_no_resource")
    exe = resource_execution(primary, employee_id=employee_id)
    ref = dict(primary.ref_json or {})
    base = {"user_id": employee_id, "command": check.command, "timeout_seconds": int(check.timeout_seconds or 600)}
    if exe["type"] == "git":
        # 和任务运行同一份凭证：私有仓库 clone / fetch 要员工的 GITLAB_TOKEN（节点只拿它做 GitLab 认证头）
        employee = session.get(tm.TeamEmployee, employee_id)
        return {**base, "kind": "git", "git_url": ref.get("git_url") or "", "ref": ref.get("ref") or "",
                "workspace": exe["workspace"], "env": dict(employee.custom_env_json or {}) if employee else {},
                "gitlab_hosts": space_gitlab_hosts(session, check.space_id)}
    if primary.kind == "ssh":
        return {**base, "kind": "ssh", "host_id": ref.get("host_id") or "", "dir": ref.get("dir") or ""}
    return {**base, "kind": "dir", "workspace": exe["workspace"]}


def _tail(text: str) -> str:
    raw = (text or "").encode("utf-8", errors="replace")
    return raw[-OUTPUT_MAX:].decode("utf-8", errors="replace") if len(raw) > OUTPUT_MAX else (text or "")


class GoalCheckRunner:
    def __init__(self, ctx: TeamContext, node_call: Callable[..., Any] | None = None) -> None:
        self.ctx = ctx
        self._node_call = node_call
        self._lock = threading.Lock()
        self._inflight: set[str] = set()

    def node_call(self, employee_id: str, params: dict[str, Any]) -> Any:
        if self._node_call is not None:
            return self._node_call(employee_id, "team_goal_check", params)
        from awb_cp.team.employees import _node

        return _node(self.ctx, employee_id, "team_goal_check", params,
                     timeout=float(params["timeout_seconds"]) + NODE_GRACE_SECONDS)

    # ---------------- 调度 ----------------

    def tick(self) -> None:
        with self.ctx.session() as session:
            ids = list(session.scalars(select(tm.TeamGoal.id).where(tm.TeamGoal.checks_requested_at.is_not(None))))
        for goal_id in ids:
            with self._lock:
                if goal_id in self._inflight:
                    continue
                self._inflight.add(goal_id)
            threading.Thread(target=self._guarded, args=(goal_id,), name=f"team-goal-checks-{goal_id[-8:]}",
                             daemon=True).start()

    def _guarded(self, goal_id: str) -> None:
        try:
            self.run_goal(goal_id)
        except Exception:  # noqa: BLE001 - 一个目标出错不能拖垮别的
            log.exception("goal %s checks crashed", goal_id)
        finally:
            with self._lock:
                self._inflight.discard(goal_id)

    # ---------------- 跑一个目标 ----------------

    def run_goal(self, goal_id: str) -> None:
        from awb_cp.team.goal_reviews import owner_target
        from awb_cp.team.goals import check_view, checks_of

        jobs: list[tuple[str, dict[str, Any] | None, str]] = []
        with self.ctx.session() as session:
            goal = session.get(tm.TeamGoal, goal_id)
            if goal is None or not goal.checks_requested_at:
                return
            target = owner_target(session, goal)
            employee_id = target[0] if target else ""
            for check in checks_of(session, [goal.id])[goal.id]:
                if check.kind != "command":
                    continue
                params, error = None, ""
                if not employee_id:
                    error = "the goal's owner cannot run checks (archived squad or employee)"
                else:
                    try:
                        params = check_params(session, check, employee_id)
                    except TeamError as exc:
                        error = exc.message
                check.state, check.updated_at = "running", iso()
                publish(session, "goal_check:updated", {"goal_id": goal.id, "check": check_view(session, check)},
                        space_id=goal.space_id)
                jobs.append((check.id, params, error))
        for check_id, params, error in jobs:
            result: dict[str, Any]
            if params is None:
                result = {"error": error}
            else:
                try:
                    raw = self.node_call(employee_id, params)
                    result = raw if isinstance(raw, dict) else {"error": f"unexpected node reply: {raw!r}"[:500]}
                except TeamError as exc:
                    result = {"error": exc.message}
                except Exception as exc:  # noqa: BLE001 - 节点调不通也要把检查收尾
                    result = {"error": str(exc) or exc.__class__.__name__}
            with self.ctx.session() as session:
                check = session.get(tm.TeamGoalCheck, check_id)
                if check is None:
                    continue
                self._apply(check, result)
                publish(session, "goal_check:updated", {"goal_id": check.goal_id,
                                                        "check": check_view(session, check)},
                        space_id=check.space_id)
        with self.ctx.session() as session:
            goal = session.get(tm.TeamGoal, goal_id)
            if goal is not None:
                self._finish(session, goal)

    @staticmethod
    def _apply(check: tm.TeamGoalCheck, result: dict[str, Any]) -> None:
        now = iso()
        check.checked_at, check.updated_at = now, now
        if result.get("error"):
            check.state, check.exit_code, check.output, check.ref = "error", None, _tail(str(result["error"])), ""
            return
        code = result.get("exit_code")
        check.exit_code = int(code) if isinstance(code, int) else None
        check.output = _tail(str(result.get("output") or ""))
        check.ref = str(result.get("ref") or "")[:256]
        timed_out = bool(result.get("timed_out"))
        if timed_out:
            check.output = (check.output + f"\n[timed out after {int(check.timeout_seconds)}s]").lstrip()
        check.state = "passed" if check.exit_code == 0 and not timed_out else "failed"

    def _finish(self, session: Session, goal: tm.TeamGoal) -> None:
        from awb_cp.team import goals as g

        purpose = goal.checks_purpose or "manual"
        checks = [c for c in g.checks_of(session, [goal.id])[goal.id] if c.kind == "command"]
        failed = [c for c in checks if c.state != "passed"]
        summary = "\n".join(f"- {c.name}: {c.state}" + (f" (exit {c.exit_code})" if c.exit_code is not None else "")
                            for c in checks)
        prev = g._snapshot(goal)  # noqa: SLF001
        changes = g._assign(goal, {"checks_requested_at": None, "checks_purpose": None})  # noqa: SLF001
        g._save(session, self.ctx, goal, prev, changes, actor_type=ACTOR_SYSTEM, actor_id="")  # noqa: SLF001
        if purpose == "submit" and goal.status == "active":
            if not failed:
                g.transition(session, self.ctx, goal, "in_review", allowed=("active",), event="checks_passed",
                             content=summary, actor_type=ACTOR_SYSTEM, actor_id="", submitted_at=iso())
                return
            g.add_timeline(session, goal, kind="system", author_type=ACTOR_SYSTEM, author_id="",
                           event="checks_failed", content=summary)
            inbox = self.ctx.services.get("inbox")
            if inbox is not None:
                inbox.notify(session, space_id=goal.space_id, recipient_id=goal.proposer_id,
                             type="goal_checks_failed", severity="attention",
                             title=f"Goal \"{goal.title}\": checks did not pass",
                             body=summary, details={"goal_id": goal.id, "failed": [c.name for c in failed]})
            note = "\n\n".join(f"Check {c.name!r} ({c.state}, exit {c.exit_code}): output tail:\n"
                               f"{(c.output or '')[-2000:]}" for c in failed)
            g._wake(session, self.ctx, goal, "checks_failed", actor_type=ACTOR_SYSTEM, actor_id="",  # noqa: SLF001
                    note=note)
            return
        g.add_timeline(session, goal, kind="system", author_type=ACTOR_SYSTEM, author_id="",
                       event="checks_failed" if failed else "checks_passed", content=summary)


def register(router: APIRouter, ctx: TeamContext) -> None:
    runner = GoalCheckRunner(ctx)
    ctx.services["goal_checks"] = runner
    ctx.jobs.add("team-goal-checks", 15.0, runner.tick)
