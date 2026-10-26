"""账号额度用完时，停掉这个账号还在跑的 agent。

发送闸（``quota.token.ensure_can_send``）只拦新的一轮；goal、后台子 agent、一跑几小时的
长轮不经过发送，用完了也拦不住。节点自己记账（``usage_meter``）每轮入账后，这里对这一轮
新入账了用量的账号看一眼额度（还在烧额度的才可能有东西要停），用完了就叫停：

* **Claude**：对每个活着的 cc-mgr 会话发 ``session/quotaStop``。cc-mgr 停掉正在跑的一轮
  和后台任务，这一轮以一条额度错误收尾；空闲会话它自己跳过。
* **Codex**：``CodexHost.quota_stop`` 先往桌面那条桥推一条额度错误，再 ``turn/interrupt``
  掉每个在跑的 thread（含子 agent）。

错误里带这一档的重置时刻，桌面据此显示提示、额度恢复后自动续跑。Team 数字员工任务跑在
同一组 daemon 上，一并被停，由任务执行器按额度用完处理（见 ``team/runner.py``）。

额度没设上限的账号、没超额的账号零开销：判定只读内存里的记账桶。叫停之后被停的轮次
不再产生用量，下一轮也就不再看这个账号。
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any, Iterable

if TYPE_CHECKING:
    from awb_common.store.types import Operator

log = logging.getLogger("awb.quota_stop")


def exceeded(op: "Operator", store: Any) -> tuple[str, int | None] | None:
    """超额就返回 ``(给用户看的说明, 重置时刻 unix ms)``；没超额 / 不限额返回 None。"""
    from awb_common.quota import token as token_quota

    try:
        token_quota.ensure_can_send(op, store)
        return None
    except token_quota.TokenQuotaError as err:
        resets_at = token_quota.current_window()[1]
        return str(err), (resets_at * 1000 if resets_at else None)


class QuotaEnforcer:
    def __init__(self, store: Any, ccmgr: Any, codex: Any) -> None:
        self._store = store
        self._ccmgr = ccmgr
        self._codex = codex

    def enforce(self, operators: Iterable["Operator"]) -> int:
        """对超额的账号叫停，返回停掉的会话 / thread 数。"""
        stopped = 0
        for op in operators:
            try:
                hit = exceeded(op, self._store)
            except Exception:  # noqa: BLE001 — 闸自己坏了（库连不上）不叫停，下一轮再看
                log.warning("quota stop: check failed operator=%s", op.id, exc_info=True)
                continue
            if hit is None:
                continue
            message, reset_at = hit
            stopped += self._stop_claude(op.id, message, reset_at)
            stopped += self._stop_codex(op.id, message, reset_at)
        return stopped

    def _stop_claude(self, operator_id: str, message: str, reset_at: int | None) -> int:
        try:
            payload = self._ccmgr.request(operator_id, "session/list", {}, timeout=3.0)
        except Exception:  # noqa: BLE001 — daemon 没在跑就没东西可停
            return 0
        stopped = 0
        for row in (payload or {}).get("sessions") or []:
            if not row.get("alive") or row.get("killing"):
                continue
            session_id = str(row.get("sessionId") or "")
            try:
                result = self._ccmgr.request(
                    operator_id,
                    "session/quotaStop",
                    {"sessionId": session_id, "message": message, "resetAt": reset_at},
                    timeout=5.0,
                )
            except Exception as e:  # noqa: BLE001 — 单条失败不拦别的，下一轮还会再试
                log.warning("quota stop: claude session=%s failed: %s", session_id, e)
                continue
            if (result or {}).get("stopped"):
                stopped += 1
                log.info("quota stop: claude operator=%s session=%s", operator_id, session_id)
        return stopped

    def _stop_codex(self, operator_id: str, message: str, reset_at: int | None) -> int:
        try:
            return int(self._codex.quota_stop(operator_id, message, reset_at))
        except Exception as e:  # noqa: BLE001 — daemon 没在跑 / 读不到状态，下一轮再试
            log.debug("quota stop: codex operator=%s skipped: %s", operator_id, e)
            return 0
