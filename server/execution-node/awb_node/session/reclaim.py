"""节点侧跨引擎会话回收:Claude 与 Codex 共用一个空闲时长,闲置超时就收掉。

为什么裁决放在节点:两个引擎的会话内存都在节点上的 daemon 里——Claude 在
cc-mgr、Codex 在 codex app-server——只有节点能同时看到两边,也只有节点在桌面
崩溃/离线后仍然活着。

**判据只有时间,没有条数。** 节点定时扫一遍(:meth:`scan_once`),把距上次活动超过
``sessions_idle_ms`` 的会话收掉;被收掉的会话下次发消息时靠 ``resume`` 接上。不设
活跃条数上限:用户手头几条会话怎么切都不会互相挤掉。

活动时间只记在两个 daemon 里(Claude 的 ``lastActivityAtMs``、Codex thread 的
``updatedAt``),所以这里是定时去读,而不是在节点另记一份 TTL。

回收手段按引擎不同——协议本就不同,不做 if-engine 挤进公共层:
- Claude: cc-mgr ``session/kill``(强杀,会 interrupt 当前轮)
- Codex:  app-server ``thread/archive``(把 rollout 移走并释放内存;``thread/unsubscribe``
           与断连都**不**释放)。对没跑过轮、磁盘无 rollout 的空 thread,archive 会
           报 ``no rollout found``,这时回退 ``thread/delete``(实测能删掉)。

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

#: 扫描间隔上限。实际间隔取 ``min(本值, 空闲时长 / 3)``:默认 30 分钟时每分钟扫一次,
#: 管理员改了阈值最多一分钟后生效。
SCAN_INTERVAL_MAX_S = 60.0


def scan_interval_s(idle_ms: int) -> float:
    return min(SCAN_INTERVAL_MAX_S, idle_ms / 3000.0)


class SessionReclaimer:
    """按引擎中立策略回收两个引擎的空闲会话。纯逻辑, 无自有线程;节点启动时挂一个
    循环定时调 :meth:`scan_once`。阻塞(要走 socket/WS 往返),调用方必须放进线程。
    """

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

    def _evict_codex(self, operator_id: str, thread_id: str) -> None:
        """淘汰一条 Codex thread:archive 优先,空 thread 回退 delete。

        ``thread/archive`` 对「没跑过轮、磁盘上没有 rollout」的 thread 会报
        ``no rollout found`` 直接失败(2026-09 实测)。这种 thread 常见于建了却
        没发消息就被丢弃的会话(草稿预热、额度拦下之前的旧版行为),它既占着内存
        又回收不掉。实测 ``thread/delete`` 能删掉它(0.145 协议里有,loaded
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

    def _evict(self, candidate: dict[str, Any]) -> bool:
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
                "session reclaim: evict failed engine=%s id=%s error=%s",
                engine, session_id, e,
            )
            return False
        log.info(
            "session reclaim: evicted idle engine=%s id=%s",
            engine, session_id,
        )
        return True


    # ------------------------------------------------------------------ #
    # 一轮扫描
    # ------------------------------------------------------------------ #

    def scan_once(self, *, now_ms: int | None = None) -> dict[str, int]:
        """跑一轮:收掉所有 operator 里闲置超过 ``sessions_idle_ms``、且不在轮内的会话。

        不抛异常——单个 operator 或单条会话失败都只记日志, 下一轮重试。
        返回 ``{"evicted": n}`` 供日志/测试断言。
        """
        try:
            idle_ms = platset.sessions_idle_ms()
        except Exception:  # noqa: BLE001 — 策略读不到就本轮不动
            log.warning("session reclaim: policy read failed", exc_info=True)
            return {"evicted": 0}

        now = now_ms if now_ms is not None else int(time.time() * 1000)
        evicted = 0
        for operator_id in self._live_operator_ids():
            for c in self._claude_candidates(operator_id) + self._codex_candidates(operator_id):
                if c["turnActive"] or now - c["lastActivityMs"] < idle_ms:
                    continue
                c["operator"] = operator_id
                if self._evict(c):
                    evicted += 1

        if evicted:
            log.info("session reclaim: pass done evicted=%d idle_ms=%d", evicted, idle_ms)
        return {"evicted": evicted}
