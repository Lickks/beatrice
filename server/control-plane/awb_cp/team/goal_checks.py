"""判据里的命令检查：平台以负责人（小队是 leader）的身份，在它归属节点上跑（节点 ``team_goal_check``）。

- 什么时候跑：每轮结算（purpose=iteration，goal_engine 打标记）、人点「立即复核」或员工 ``goal_checks_run``（manual）、
  合并门（merge：员工 ``merge_request_create`` 后在 MR 源分支上跑这个项目的检查）。goals.request_checks 只打标记
  ``checks_requested_at``，这里另起线程跑，不占后台任务线程（一条命令可以跑几十分钟）
- 在哪跑：检查所属项目的主资源。awb + git → 远端默认分支（或资源指定的 ref；合并门用 MR 源分支）的干净副本；
  ssh → 远程机项目目录；awb 其它来源 → 员工工位里那份项目目录原地跑
- 跑完：iteration / manual 更新检查行的当前状态与指标、每条记一行 ``team_goal_check_results``、清掉标记，结算交给
  goal_engine；merge 不动检查行（它们代表默认分支），之前在默认分支上过了的这次没过就不合并、叫醒负责人
"""

from __future__ import annotations

import logging
import threading
from typing import Any, Callable

from fastapi import APIRouter
from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import ACTOR_SYSTEM, TeamContext, TeamError, iso, new_id, publish

log = logging.getLogger("awb.cp.team.goal_checks")

OUTPUT_MAX = 16384
NODE_GRACE_SECONDS = 60


def check_params(session: Session, check: tm.TeamGoalCheck, employee_id: str, ref: str | None = None) -> dict[str, Any]:
    """一条命令型检查发给节点的参数；项目没有能跑的资源时 TeamError。"""
    from awb_cp.team.projects import project_resources, resource_execution
    from awb_cp.team.vcs import space_gitlab_hosts

    resources = project_resources(session, check.project_id or "") if check.project_id else []
    primary = next((r for r in resources if r.kind == "awb"), None) or next(
        (r for r in resources if r.kind == "ssh"), None)
    if primary is None:
        raise TeamError("the check's project has no AWB or SSH resource to run in", "team_goal_check_no_resource")
    exe = resource_execution(primary, employee_id=employee_id)
    ref_json = dict(primary.ref_json or {})
    base = {"user_id": employee_id, "command": check.command, "timeout_seconds": int(check.timeout_seconds or 600)}
    if exe["type"] == "git":
        # 和任务运行同一份凭证：私有仓库 clone / fetch 要员工的 GITLAB_TOKEN（节点只拿它做 GitLab 认证头）
        employee = session.get(tm.TeamEmployee, employee_id)
        return {**base, "kind": "git", "git_url": ref_json.get("git_url") or "", "ref": ref or ref_json.get("ref") or "",
                "workspace": exe["workspace"], "env": dict(employee.custom_env_json or {}) if employee else {},
                "gitlab_hosts": space_gitlab_hosts(session, check.space_id)}
    if ref is not None:
        raise TeamError("the merge gate can only check projects with a Git repository", "team_goal_check_no_resource")
    if primary.kind == "ssh":
        return {**base, "kind": "ssh", "host_id": ref_json.get("host_id") or "", "dir": ref_json.get("dir") or ""}
    return {**base, "kind": "dir", "workspace": exe["workspace"]}


def _tail(text: str) -> str:
    raw = (text or "").encode("utf-8", errors="replace")
    return raw[-OUTPUT_MAX:].decode("utf-8", errors="replace") if len(raw) > OUTPUT_MAX else (text or "")


RESULT_OUTPUT_MAX = 4096


def _outcome(check: tm.TeamGoalCheck, result: dict[str, Any]) -> dict[str, Any]:
    """节点结果 → {state, exit_code, output, ref, metric_value}：退出码 0、没超时、有指标时指标达标才算过。"""
    from awb_cp.team.goals import metric_met, read_metric

    if result.get("error"):
        return {"state": "error", "exit_code": None, "output": _tail(str(result["error"])), "ref": "",
                "metric_value": None}
    code = result.get("exit_code")
    exit_code = int(code) if isinstance(code, int) else None
    output = _tail(str(result.get("output") or ""))
    timed_out = bool(result.get("timed_out"))
    if timed_out:
        output = (output + f"\n[timed out after {int(check.timeout_seconds)}s]").lstrip()
    value = read_metric(output, check.metric_json) if check.metric_json else None
    passed = exit_code == 0 and not timed_out
    if check.metric_json:
        if value is None:
            output = (output + f"\n[metric: no number matching /{check.metric_json['pattern']}/ in the output]").lstrip()
        passed = passed and metric_met(value, check.metric_json)
    return {"state": "passed" if passed else "failed", "exit_code": exit_code, "output": output,
            "ref": str(result.get("ref") or "")[:256], "metric_value": value}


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
            jobs = [("goal", i) for i in session.scalars(
                select(tm.TeamGoal.id).where(tm.TeamGoal.checks_requested_at.is_not(None)))]
            jobs += [("merge", i) for i in session.scalars(
                select(tm.TeamMergeRequest.id).where(tm.TeamMergeRequest.state == "verifying"))]
        for kind, ident in jobs:
            key = f"{kind}:{ident}"
            with self._lock:
                if key in self._inflight:
                    continue
                self._inflight.add(key)
            target = self.run_goal if kind == "goal" else self.run_merge_gate
            threading.Thread(target=self._guarded, args=(key, target, ident), name=f"team-checks-{ident[-8:]}",
                             daemon=True).start()

    def _guarded(self, key: str, target: Callable[[str], None], ident: str) -> None:
        try:
            target(ident)
        except Exception:  # noqa: BLE001 - 一个目标出错不能拖垮别的
            log.exception("checks %s crashed", key)
        finally:
            with self._lock:
                self._inflight.discard(key)

    def _run_all(self, employee_id: str, jobs: list[tuple[str, dict[str, Any] | None, str]]
                 ) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        for check_id, params, error in jobs:
            if params is None:
                out[check_id] = {"error": error}
                continue
            try:
                raw = self.node_call(employee_id, params)
                out[check_id] = raw if isinstance(raw, dict) else {"error": f"unexpected node reply: {raw!r}"[:500]}
            except TeamError as exc:
                out[check_id] = {"error": exc.message}
            except Exception as exc:  # noqa: BLE001 - 节点调不通也要把检查收尾
                out[check_id] = {"error": str(exc) or exc.__class__.__name__}
        return out

    @staticmethod
    def _jobs(session: Session, checks: list[tm.TeamGoalCheck], employee_id: str, ref: str | None = None
              ) -> list[tuple[str, dict[str, Any] | None, str]]:
        jobs = []
        for check in checks:
            params, error = None, ""
            if not employee_id:
                error = "the goal's owner cannot run checks (archived squad or employee)"
            else:
                try:
                    params = check_params(session, check, employee_id, ref)
                except TeamError as exc:
                    error = exc.message
            jobs.append((check.id, params, error))
        return jobs

    @staticmethod
    def _result_row(check: tm.TeamGoalCheck, outcome: dict[str, Any], purpose: str, *, iteration_id: str | None,
                    merge_request_id: str | None = None) -> tm.TeamGoalCheckResult:
        return tm.TeamGoalCheckResult(
            id=new_id("tgcr"), goal_id=check.goal_id, space_id=check.space_id, check_id=check.id,
            iteration_id=iteration_id, merge_request_id=merge_request_id, purpose=purpose, state=outcome["state"],
            exit_code=outcome["exit_code"], metric_value=outcome["metric_value"], ref=outcome["ref"],
            output=outcome["output"][-RESULT_OUTPUT_MAX:], created_at=iso())

    # ---------------- 跑一个目标的判据 ----------------

    def run_goal(self, goal_id: str) -> None:
        from awb_cp.team.goal_engine import open_iteration, owner_target
        from awb_cp.team.goals import check_view, checks_of

        with self.ctx.session() as session:
            goal = session.get(tm.TeamGoal, goal_id)
            if goal is None or not goal.checks_requested_at:
                return
            target = owner_target(session, goal)
            employee_id = target[0] if target else ""
            purpose = goal.checks_purpose or "manual"
            it = open_iteration(session, goal.id) if purpose == "iteration" else None
            iteration_id = it.id if it is not None else None
            checks = [c for c in checks_of(session, [goal.id])[goal.id] if c.kind == "command"]
            jobs = self._jobs(session, checks, employee_id)
            for check in checks:
                check.state, check.updated_at = "running", iso()
                publish(session, "goal_check:updated", {"goal_id": goal.id, "check": check_view(session, check)},
                        space_id=goal.space_id)
        results = self._run_all(employee_id, jobs)
        with self.ctx.session() as session:
            for check_id, result in results.items():
                check = session.get(tm.TeamGoalCheck, check_id)
                if check is None:
                    continue
                outcome = _outcome(check, result)
                now = iso()
                check.state, check.exit_code, check.output, check.ref = outcome["state"], outcome["exit_code"], \
                    outcome["output"], outcome["ref"]
                check.metric_value, check.checked_at, check.updated_at = outcome["metric_value"], now, now
                session.add(self._result_row(check, outcome, purpose, iteration_id=iteration_id))
                publish(session, "goal_check:updated", {"goal_id": check.goal_id,
                                                        "check": check_view(session, check)},
                        space_id=check.space_id)
            goal = session.get(tm.TeamGoal, goal_id)
            if goal is not None:
                self._finish(session, goal, purpose)

    def _finish(self, session: Session, goal: tm.TeamGoal, purpose: str) -> None:
        from awb_cp.team import goals as g

        checks = [c for c in g.checks_of(session, [goal.id])[goal.id] if c.kind == "command"]
        failed = [c for c in checks if c.state != "passed"]
        summary = "\n".join(f"- {c.name}: {c.state}" + (f" (exit {c.exit_code})" if c.exit_code is not None else "")
                            + (f", value {c.metric_value:g}" if c.metric_value is not None else "") for c in checks)
        prev = g._snapshot(goal)  # noqa: SLF001
        changes = g._assign(goal, {"checks_requested_at": None, "checks_purpose": None})  # noqa: SLF001
        g._save(session, self.ctx, goal, prev, changes, actor_type=ACTOR_SYSTEM, actor_id="")  # noqa: SLF001
        if purpose != "iteration":  # 每轮结算的结果进迭代记录，不再刷时间线
            g.add_timeline(session, goal, kind="system", author_type=ACTOR_SYSTEM, author_id="",
                           event="checks_failed" if failed else "checks_passed", content=summary)

    # ---------------- 合并门 ----------------

    def run_merge_gate(self, mr_id: str) -> None:
        """在 MR 源分支上跑这个项目的命令检查：之前在默认分支上过了的，这次都得过，才合并。"""
        from awb_cp.team.goal_engine import owner_target
        from awb_cp.team.goals import checks_of, get_goal, goal_chain

        with self.ctx.session() as session:
            row = session.get(tm.TeamMergeRequest, mr_id)
            if row is None or row.state != "verifying":
                return
            goal = get_goal(session, row.goal_id) if row.goal_id else None
            chain = goal_chain(session, goal) if goal is not None else []
            checks = [c for rows in checks_of(session, [x.id for x in chain]).values() for c in rows
                      if c.kind == "command" and c.project_id == row.project_id]
            baseline = {c.id: c.state for c in checks}
            target = owner_target(session, goal) if goal is not None else None
            employee_id = target[0] if target else row.employee_id
            jobs = self._jobs(session, checks, employee_id, ref=row.source_branch)
        results = self._run_all(employee_id, jobs) if jobs else {}
        from awb_cp.team.merge_requests import gate_done

        with self.ctx.session() as session:
            row = session.get(tm.TeamMergeRequest, mr_id)
            if row is None or row.state != "verifying":
                return
            worse: list[str] = []
            for check_id, result in results.items():
                check = session.get(tm.TeamGoalCheck, check_id)
                if check is None:
                    continue
                outcome = _outcome(check, result)
                session.add(self._result_row(check, outcome, "merge", iteration_id=None, merge_request_id=row.id))
                if baseline.get(check_id) == "passed" and outcome["state"] != "passed":
                    worse.append(f"{check.name}: {outcome['state']} (exit {outcome['exit_code']})\n"
                                 f"{outcome['output'][-1500:]}")
            gate_done(session, self.ctx, row, worse)


def register(router: APIRouter, ctx: TeamContext) -> None:
    runner = GoalCheckRunner(ctx)
    ctx.services["goal_checks"] = runner
    ctx.jobs.add("team-goal-checks", 15.0, runner.tick)
