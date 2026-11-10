"""第 25 项：数字员工的 Beatrice 5 小时额度（契约 9.6）。

- ``GET /v1/employees/{id}/quota``：从它的归属节点取本窗口额度（节点 ``team_quota``，和 Solo 额度卡片同一个口径）。
  取不到一律 ``state="unknown"``、``used_pct=None``，不报 0
- 提前告警：订阅运行终态，把数字员工记进待查集合；后台任务（几秒一轮，事务外调节点）查它的额度，
  本窗口已用 ≥ 80% 给所有者发 ``quota_warning``；运行因 ``quota.window_exhausted`` 失败给所有者发 ``quota_exhausted``。
  同一窗口各发一次，``team_employees.quota_alert_window`` 记 ``<窗口起点>`` 或 ``<窗口起点>|exhausted``

为什么订阅运行终态而不定时全量扫：数字员工的额度只被它自己的运行消耗，用量在运行结束时才记账，
所以运行结束就是用量变化的唯一时刻；全量扫要给每个空闲员工反复调节点，白白多出调用。
"""

from __future__ import annotations

import logging
import re
import threading
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends

from awb_cp.team import models as tm
from awb_cp.team.core import ACTOR_EMPLOYEE, TeamContext, ok, user_dependency

log = logging.getLogger("awb.cp.team.quota")

WINDOW_EXHAUSTED = "quota.window_exhausted"
WARN_PCT = 80.0
WINDOW = timedelta(hours=5)
#: 一轮额度检查的总时限：最多 8 个员工并发，超出就放弃剩下的，下一轮再查
DRAIN_TIMEOUT = 15.0
DRAIN_WORKERS = 8
#: 节点那边的时区（``awb_common.quota.token._TZ``），通知正文里的「几点恢复」按它写
_TZ = ZoneInfo("Asia/Shanghai")
_RESETS_AT_RE = re.compile(r"\[quota\.window_exhausted resets_at=([^\]\s]+)\]")
_TERMINAL = ("completed", "failed", "cancelled")


def parse_resets_at(error: str | None) -> str | None:
    """从 ``quota.window_exhausted`` 的报错尾巴里取 ``resets_at``（节点 ``window_exhausted_error`` 写的）。"""
    m = _RESETS_AT_RE.search(error or "")
    return m.group(1) if m else None


def quota_view(raw: Any) -> dict[str, Any]:
    """节点 ``team_quota`` 的结果 → 接口形状。``raw=None`` 是取不到。
    ``used`` / ``limit`` 是本窗口已用和上限的 token 数，只在算得出 ``used_pct`` 时给，其余为 None。
    不限额时 ``used_pct=None``、``unlimited=True``。"""
    if not isinstance(raw, dict):
        return {"used_pct": None, "used": None, "limit": None, "window_start": None, "resets_at": None,
                "state": "unknown", "unlimited": False}
    view = {"used_pct": None, "used": None, "limit": None, "window_start": raw.get("window_start"),
            "resets_at": raw.get("resets_at"), "state": "ok", "unlimited": not raw.get("limit")}
    if view["unlimited"]:
        return view
    try:
        used, limit = int(raw.get("used")), int(raw.get("limit"))
    except (TypeError, ValueError):
        return {**view, "state": "unknown", "unlimited": False}
    pct = round(used * 100.0 / limit, 1)
    view.update(used_pct=pct, used=used, limit=limit)
    view["state"] = "exhausted" if used >= limit else "warning" if pct >= WARN_PCT else "ok"
    return view


def fetch_quota(ctx: TeamContext, employee_id: str) -> dict[str, Any]:
    """调归属节点取额度；没有归属节点、节点不通、报错都算取不到。不要在开着的事务里调。"""
    from awb_cp.team.employees import _node

    try:
        return quota_view(_node(ctx, employee_id, "team_quota", {}, timeout=10))
    except Exception as error:  # noqa: BLE001 - 取不到就是 unknown
        # 没有归属节点是员工的配置状态，每次刷新都一样，不进 INFO；节点不通才是信号。
        level = logging.DEBUG if getattr(error, "code", "") == "team_no_home_node" else logging.INFO
        log.log(level, "quota for employee %s unavailable: %s", employee_id, error)
        return quota_view(None)


def _parse(ts: str | None) -> datetime | None:
    try:
        return datetime.fromisoformat(str(ts)) if ts else None
    except ValueError:
        return None


def _same_window(prev: str | None, cur: str) -> bool:
    """同一窗口：起点逐字相同。窗口是固定起点的（跟订阅档，或这个人的首次使用时刻），
    相邻两档的起点至少差 5 小时，所以按相等判断就够，不需要容差。"""
    a, b = _parse(prev), _parse(cur)
    return bool(a and b and a == b)


def _hhmm(resets_at: str | None) -> str:
    dt = _parse(resets_at)
    return dt.astimezone(_TZ).strftime("%H:%M") if dt else ""


def alert(session: Any, ctx: TeamContext, employee: tm.TeamEmployee, *, kind: str, window_start: str | None,
          resets_at: str | None, used_pct: float | None) -> bool:
    """给所有者发一条额度通知（``warning`` / ``exhausted``），同一窗口每种一次。返回发没发。"""
    inbox = ctx.services.get("inbox")
    if inbox is None or not window_start:
        return False
    prev, _, tag = (employee.quota_alert_window or "").partition("|")
    same = _same_window(prev, window_start)
    if same and (kind == "warning" or tag == "exhausted"):
        return False
    hhmm = _hhmm(resets_at)
    when = f"，{hhmm} 恢复" if hhmm else "，稍后恢复"
    if kind == "exhausted":
        ntype, title = "quota_exhausted", f"{employee.name} 的 Beatrice 5 小时额度已用完"
        body = f"Beatrice 5 小时额度已用完{when}。没跑完的运行到点自动重跑，恢复前它接不了新的运行。"
    else:
        pct = f"{used_pct:g}%" if used_pct is not None else f"{WARN_PCT:g}%"
        ntype, title = "quota_warning", f"{employee.name} 的 Beatrice 5 小时额度已用 {pct}"
        body = f"Beatrice 5 小时额度已用 {pct}{when}。用完后要等恢复才能接新的运行。"
    inbox.notify(session, space_id=employee.space_id, recipient_id=employee.owner_id, type=ntype, title=title,
                 body=body, severity="attention", actor_type=ACTOR_EMPLOYEE, actor_id=employee.user_id,
                 details={"employee_id": employee.user_id, "used_pct": used_pct if used_pct is not None else "",
                          "window_start": window_start, "resets_at": resets_at or ""})
    base = prev if same else window_start
    employee.quota_alert_window = f"{base}|exhausted" if kind == "exhausted" else base
    return True


class QuotaAlerts:
    """运行终态 → 待查；后台任务事务外调节点，再开事务发通知。"""

    def __init__(self, ctx: TeamContext) -> None:
        self.ctx = ctx
        self._lock = threading.Lock()
        #: employee_id -> 最近一次 window_exhausted 失败的报错（None = 只查 80%）
        self._pending: dict[str, str | None] = {}

    def on_run_status_changed(self, session: Any, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
        if run.status not in _TERMINAL or prev_status == run.status:
            return
        exhausted = run.status == "failed" and run.failure_reason == WINDOW_EXHAUSTED
        with self._lock:
            if exhausted:
                self._pending[run.employee_id] = run.error or ""
            else:
                self._pending.setdefault(run.employee_id, None)

    def drain(self) -> None:
        with self._lock:
            pending, self._pending = self._pending, {}
        if not pending:
            return
        pool = ThreadPoolExecutor(max_workers=min(DRAIN_WORKERS, len(pending)),
                                  thread_name_prefix="team-quota")
        futures = {pool.submit(self._check, employee_id, error): employee_id
                   for employee_id, error in pending.items()}
        done, not_done = wait(futures, timeout=DRAIN_TIMEOUT)
        for future in done:
            error = future.exception()
            if error is not None:
                log.error("quota alert for employee %s failed", futures[future], exc_info=error)
        for future in not_done:
            employee_id = futures[future]
            log.warning("quota alert for employee %s timed out after %.0fs", employee_id, DRAIN_TIMEOUT)
        # 超时的不是「已经通知过」：把它们的待办放回去，下一轮 drain 再试。
        # 只 log 的话用户永远收不到「额度几点恢复」这条提醒。
        if not_done:
            with self._lock:
                for future in not_done:
                    employee_id = futures[future]
                    self._pending.setdefault(employee_id, pending[employee_id])
        # 不 join：在跑的请求自己带 10 秒超时，线程池线程会自然结束，这轮不再等它们。
        pool.shutdown(wait=False, cancel_futures=True)

    def _check(self, employee_id: str, error: str | None) -> None:
        q = fetch_quota(self.ctx, employee_id)
        with self.ctx.session() as session:
            emp = session.get(tm.TeamEmployee, employee_id)
            if emp is None or emp.archived_at:
                return
            if error is not None:
                resets_at = q["resets_at"] or parse_resets_at(error)
                # 窗口起点 = 恢复时刻 - 5 小时：节点取不到时只能从报错尾巴倒推，倒推不出来
                # 就没法判断「是不是同一档」，宁可不发也不重复打扰。
                window_start = q["window_start"] or (
                    (_parse(resets_at) - WINDOW).isoformat(timespec="seconds") if _parse(resets_at)
                    else None)
                alert(session, self.ctx, emp, kind="exhausted", window_start=window_start, resets_at=resets_at,
                      used_pct=q["used_pct"])
            elif q["used_pct"] is not None and q["used_pct"] >= WARN_PCT:
                alert(session, self.ctx, emp, kind="warning", window_start=q["window_start"],
                      resets_at=q["resets_at"], used_pct=q["used_pct"])


def register(router: APIRouter, ctx: TeamContext) -> None:
    from awb_cp.team.employees import _visible

    current_user = user_dependency(ctx)
    alerts = QuotaAlerts(ctx)
    ctx.services["quota"] = alerts
    ctx.bus.on("run.status_changed", alerts.on_run_status_changed)
    ctx.jobs.add("team-quota-alerts", 5.0, alerts.drain, threaded=True)

    @router.get("/v1/employees/{employee_id}/quota")
    def get_quota(employee_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            _visible(session, employee_id, user["id"])
        return ok(fetch_quota(ctx, employee_id))
