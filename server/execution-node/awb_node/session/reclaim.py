"""节点侧跨引擎会话回收:Claude 与 Codex 共享同一份活跃上限与空闲阈值。

为什么裁决放在节点:两个引擎的会话内存都在节点上的 daemon 里——Claude 在
cc-mgr、Codex 在 codex app-server——只有节点能同时看到两边,也只有节点在桌面
崩溃/离线后仍然活着。所以「两引擎活跃会话合计不超过 N」这件事必须在这里算。

与 cc-mgr 自带策略的关系:``cc-mgr`` 的 ``SessionRegistry`` 仍有自己的空闲回收与
上限(同一份值),那是 **Claude 引擎内部**的同步快闸(创建时立刻淘汰);本模块是
**跨引擎**那层:空闲回收覆盖 Codex(它自己完全没有),上限按两引擎合计裁决。

回收手段按引擎不同——协议本就不同,不做 if-engine 挤进公共层:
- Claude: cc-mgr ``session/kill``(强杀,会 interrupt 当前轮)
- Codex:  app-server ``thread/archive``(实测唯一能真正释放内存的操作;
           ``thread/unsubscribe`` 与断连都**不**释放)

**绝不动正在跑一轮的会话**:Claude 的 kill 会打断用户, Codex 的 archive 会把
mid-turn 线程摘走。两边「是否在轮内」都取各自 daemon 的状态, 而不是猜。
"""

from __future__ import annotations

import logging
import time
from typing import TYPE_CHECKING, Any

from awb_common.admin import platform_settings as platset

if TYPE_CHECKING:
    from awb_node.session.ccmgr import CcMgrHost
    from awb_node.session.codex_host import CodexHost

log = logging.getLogger("awb.session_reclaim")


class SessionReclaimer:
    """按引擎中立策略回收两个引擎的活跃会话。纯逻辑, 无自有线程。"""

    def __init__(self, ccmgr: "CcMgrHost", codex: "CodexHost") -> None:
        self._ccmgr = ccmgr
        self._codex = codex

    # ------------------------------------------------------------------ #
    # 候选收集
    # ------------------------------------------------------------------ #

    def _live_operator_ids(self) -> list[str]:
        """两个 host 里当前有活 daemon 的 operator id 并集。"""
        ids: set[str] = set()
        for host in (self._ccmgr, self._codex):
            try:
                for row in host.status().get("daemons", []):
                    if row.get("alive") and row.get("operator"):
                        ids.add(str(row["operator"]))
            except Exception:  # noqa: BLE001 — 单 host 状态读不到不该让整轮失败
                log.warning("session reclaim: host status failed", exc_info=True)
        return sorted(ids)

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

    def _evict(self, candidate: dict[str, Any], reason: str) -> bool:
        engine = candidate["engine"]
        session_id = candidate["id"]
        try:
            if engine == "claude":
                self._ccmgr.request(
                    candidate["operator"], "session/kill", {"sessionId": session_id}, timeout=5.0
                )
            else:
                self._codex.request(
                    candidate["operator"], "thread/archive", {"threadId": session_id}, timeout=5.0
                )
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
    # 一轮扫描
    # ------------------------------------------------------------------ #

    def scan_once(self, *, now_ms: int | None = None) -> dict[str, int]:
        """跑一轮:先按空闲阈值回收, 再按两引擎合计上限做 LRU 淘汰。

        返回计数汇总 (供日志/测试断言), 不抛异常——单个 operator 或单条会话失败
        都只记日志, 下一轮重试。
        """
        try:
            max_live = platset.sessions_max_live()
            idle_ms = platset.sessions_idle_ms()
        except Exception:  # noqa: BLE001 — 策略读不到就本轮不动
            log.warning("session reclaim: policy read failed", exc_info=True)
            return {"idle": 0, "cap": 0}

        now = now_ms if now_ms is not None else int(time.time() * 1000)
        idle_evicted = 0
        cap_evicted = 0

        for operator_id in self._live_operator_ids():
            candidates = self._claude_candidates(operator_id) + self._codex_candidates(operator_id)
            for c in candidates:
                c["operator"] = operator_id

            # 1) 空闲回收:非轮内、且距上次活动超过空闲阈值。
            kept: list[dict[str, Any]] = []
            for c in candidates:
                if (
                    idle_ms > 0
                    and not c["turnActive"]
                    and (now - c["lastActivityMs"]) >= idle_ms
                    and self._evict(c, "idle")
                ):
                    idle_evicted += 1
                else:
                    kept.append(c)

            # 2) 合计上限:超出后按最久未活动优先淘汰, 仍跳过轮内会话。
            if max_live > 0 and len(kept) > max_live:
                # 最久未活动的排前面;轮内的沉底, 不到万不得已不动。
                ordered = sorted(kept, key=lambda c: (c["turnActive"], c["lastActivityMs"]))
                overflow = len(kept) - max_live
                for c in ordered:
                    if overflow <= 0:
                        break
                    if c["turnActive"]:
                        continue
                    if self._evict(c, "cap"):
                        cap_evicted += 1
                        overflow -= 1

        if idle_evicted or cap_evicted:
            log.info(
                "session reclaim: pass done idle=%d cap=%d max_live=%d idle_ms=%d",
                idle_evicted, cap_evicted, max_live, idle_ms,
            )
        return {"idle": idle_evicted, "cap": cap_evicted}
