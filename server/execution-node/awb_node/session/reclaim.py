"""节点侧跨引擎会话回收:Claude 与 Codex 共享同一个工作集上限。

为什么裁决放在节点:两个引擎的会话内存都在节点上的 daemon 里——Claude 在
cc-mgr、Codex 在 codex app-server——只有节点能同时看到两边。所以「两引擎活跃会话
合计不超过 N」这件事必须在这里算。

**触发点是「创建前腾位」,不是定时扫描。** 会话数只会因为「新开一条」而变多,所以
在创建类请求(`query/start` / `thread/start`)放行之前查一次、超了就按 LRU 收掉最久
没动的空闲会话即可。早先的两条路径都已删除:

- 按空闲时长回收——它猜"这条还有没有人在用",对「一次开好几条、来回切着聊」判错
  (把用户正切回来的那条踢掉);
- 周期扫描 + 可配的回收间隔——创建前腾位已经覆盖了唯一的增长入口,定时器没有额外
  作用,那个间隔旋钮也随之下线。

与 cc-mgr 自带策略的关系:``cc-mgr`` 的 ``SessionRegistry`` 仍有自己的上限(同一份
值),那是 **Claude 引擎内部**的同步快闸(创建时立刻淘汰);本模块是**跨引擎**那层:
上限按两引擎合计裁决。

回收手段按引擎不同——协议本就不同,不做 if-engine 挤进公共层:
- Claude: cc-mgr ``session/kill``(强杀,会 interrupt 当前轮)
- Codex:  app-server ``thread/archive``(把 rollout 移走并释放内存;``thread/unsubscribe``
           与断连都**不**释放)。对没跑过轮、磁盘无 rollout 的空 thread,archive 会
           报 ``no rollout found``,这时回退 ``thread/delete``(实测能删掉)。

**绝不动正在跑一轮的会话**:Claude 的 kill 会打断用户, Codex 的 archive 会把
mid-turn 线程摘走。两边「是否在轮内」都取各自 daemon 的状态, 而不是猜。腾不出位就
放行创建(宁可短暂超限, 也不打断用户)。
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from awb_common.admin import platform_settings as platset

if TYPE_CHECKING:
    from awb_node.session.ccmgr import CcMgrHost
    from awb_node.session.codex_host import CodexHost

log = logging.getLogger("awb.session_reclaim")


class SessionReclaimer:
    """按引擎中立策略回收两个引擎的活跃会话。纯逻辑, 无自有线程、无定时器。

    唯一的入口是 :meth:`make_room`——在**创建一条新会话之前**同步调用,保证落库/放行
    之后合计不超过上限。阻塞(要走 socket/WS 往返),调用方必须放进线程里(`asyncio`
    的 ``to_thread``),不要卡事件循环。
    """

    def __init__(self, ccmgr: "CcMgrHost", codex: "CodexHost") -> None:
        self._ccmgr = ccmgr
        self._codex = codex

    # ------------------------------------------------------------------ #
    # 候选收集
    # ------------------------------------------------------------------ #

    def _claude_candidates(self, operator_id: str) -> list[dict[str, Any]]:
        try:
            payload = self._ccmgr.request(operator_id, "session/list", {}, timeout=3.0)
        except Exception:  # noqa: BLE001 — daemon 没起/掉线都当没有候选
            return []
        sessions = payload.get("sessions") if isinstance(payload, dict) else None
        out: list[dict[str, Any]] = []
        for row in sessions or []:
            if not isinstance(row, dict) or not row.get("alive", True):
                continue
            out.append(
                {
                    "engine": "claude",
                    "id": str(row.get("sessionId") or ""),
                    "lastActivityMs": int(row.get("lastActivityAtMs") or 0),
                    # turnActive: 正在跑一轮 / kill 窗口内, 都不回收。
                    "turnActive": bool(row.get("turnActive")) or bool(row.get("killing")),
                }
            )
        return [c for c in out if c["id"]]

    def _codex_candidates(self, operator_id: str) -> list[dict[str, Any]]:
        try:
            rows = self._codex.loaded_thread_states(operator_id)
        except Exception:  # noqa: BLE001
            return []
        return [
            {
                "engine": "codex",
                "id": str(row.get("threadId") or ""),
                "lastActivityMs": int(row.get("lastActivityMs") or 0),
                "turnActive": bool(row.get("turnActive")),
            }
            for row in rows
            if row.get("threadId")
        ]

    # ------------------------------------------------------------------ #
    # 回收动作
    # ------------------------------------------------------------------ #

    def _evict_codex(self, operator_id: str, thread_id: str) -> None:
        """淘汰一条 Codex thread:archive 优先,空 thread 回退 delete。

        ``thread/archive`` 对「没跑过轮、磁盘上没有 rollout」的 thread 会报
        ``no rollout found`` 直接失败(2026-09 实测)。这种 thread 常见于建了却
        没发消息就被丢弃的会话(草稿预热、额度拦下之前的旧版行为),它既占着活跃
        名额又回收不掉。实测 ``thread/delete`` 能删掉它(0.145 协议里有,loaded
        列表立刻清空),所以撞到 no rollout 就改用它。非空 thread 不走 delete ——
        archive 只把 rollout 移走、保留历史,delete 是彻底删除,不该拿它动真会话。
        """
        try:
            self._codex.request(
                operator_id, "thread/archive", {"threadId": thread_id}, timeout=5.0
            )
            return
        except Exception as e:  # noqa: BLE001 — 只在空 thread 这一种情况下回退
            if "no rollout found" not in str(e):
                raise
            log.info(
                "session reclaim: empty codex thread has no rollout; deleting threadId=%s",
                thread_id,
            )
        self._codex.request(operator_id, "thread/delete", {"threadId": thread_id}, timeout=5.0)

    def _evict(self, candidate: dict[str, Any], reason: str) -> bool:
        engine = candidate["engine"]
        session_id = candidate["id"]
        try:
            if engine == "claude":
                self._ccmgr.request(
                    candidate["operator"], "session/kill", {"sessionId": session_id}, timeout=5.0
                )
            else:
                self._evict_codex(candidate["operator"], session_id)
        except Exception as e:  # noqa: BLE001 — 单条回收失败不阻断整轮
            log.warning(
                "session reclaim: evict failed engine=%s reason=%s error=%s",
                engine, reason, e,
            )
            return False
        log.info(
            "session reclaim: evicted engine=%s id=%s reason=%s",
            engine, session_id, reason,
        )
        return True

    # ------------------------------------------------------------------ #
    # 创建前腾位
    # ------------------------------------------------------------------ #

    def make_room(self, operator_id: str, *, reserve: int = 1) -> dict[str, int]:
        """为这个 operator 即将创建的 ``reserve`` 条会话腾出位置。

        创建**之前**调用:目标状态是「放行后合计不超过上限」。做法是按最久未活动优先
        淘汰空闲会话(跳过正在跑一轮的),直到 ``现有 + reserve <= 上限``;若可淘汰的
        不够(剩下的都在跑),就放行——宁可短暂超限, 也不打断用户。

        阻塞调用,调用方必须放进线程。不抛异常:单个候选淘汰失败只记日志。
        返回 ``{"evicted": n}`` 供日志/测试断言。
        """
        try:
            max_live = platset.sessions_max_live()
        except Exception:  # noqa: BLE001 — 策略读不到就不动
            log.warning("session reclaim: policy read failed", exc_info=True)
            return {"evicted": 0}
        if max_live <= 0:
            return {"evicted": 0}

        candidates = self._claude_candidates(operator_id) + self._codex_candidates(operator_id)
        for c in candidates:
            c["operator"] = operator_id

        # 放行 reserve 条之后仍要不超上限 → 现有最多留 max_live - reserve 条。
        target = max_live - max(0, reserve)
        overflow = len(candidates) - target
        if overflow <= 0:
            return {"evicted": 0}

        # 最久未活动的排前面;轮内的沉底, 不到万不得已不动。
        ordered = sorted(candidates, key=lambda c: (c["turnActive"], c["lastActivityMs"]))
        evicted = 0
        skipped_active = 0
        failed = 0
        for c in ordered:
            if overflow <= 0:
                break
            if c["turnActive"]:
                skipped_active += 1
                continue
            if self._evict(c, "cap"):
                evicted += 1
                overflow -= 1
            else:
                failed += 1

        if evicted:
            log.info(
                "session reclaim: made room operator=%s evicted=%d max_live=%d",
                operator_id, evicted, max_live,
            )
        elif overflow > 0:
            # 腾不出位就放行(不拦创建)。两种原因要分开报:候选都在跑一轮,
            # 还是淘汰动作本身失败(如 codex 空 thread 无可 archive 的 rollout)——
            # 后者是 codex 的已知限制,不是"会话在忙"。
            log.info(
                "session reclaim: could not make room operator=%s live=%d max_live=%d "
                "skipped_active=%d evict_failed=%d (allowing create)",
                operator_id, len(candidates), max_live, skipped_active, failed,
            )
        return {"evicted": evicted}
