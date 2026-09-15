"""Per-operator token budget inside one 5-hour subscription window.

同一份订阅由全节点共用，这里限的是「每一档 5 小时里，单个账号最多能烧多少
token」。用量直接从 ``turns`` 表按窗口求和（输入 + 输出 + 缓存读 + 缓存写），
不另存余额，所以不存在对账问题，也不需要定时重置任务。

窗口跟共享订阅自己的 5 小时档对齐（``engine_auth`` 快照里的 ``fiveHour.resetsAt``
往前推 5 小时），这样桌面卡片里「订阅余量」和「我的额度」两条进度条同起同落。
拿不到订阅快照（网关模式 / 未登录 / 限流）时退化成「最近 5 小时滚动窗口」，
额度依然生效，只是重置时刻不再是整档。

拦截点在各引擎的桥上,拦的都是「会新建会话 / 会开一轮真正调模型」的请求:
Claude 是 ``query/start`` / ``query/send``,Codex 是 ``thread/start`` /
``turn/start``。超额后发不出新消息,正在跑的那一轮不打断(用量在轮次结束后才
上报,所以允许最后一轮小幅超支)。

Codex 侧为什么连 ``thread/start`` 一起拦:那个方法凭空建 thread,而没跑过轮的
thread 磁盘上没有 rollout,``thread/archive`` 会报 ``no rollout found`` 清不掉
(2026-09 实测)。只在 ``turn/start`` 拦的话,额度用尽时新建任务会先建出一个谁也
回收不掉、下次 resume 还永久报错的空 thread。
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo

if TYPE_CHECKING:
    from awb_common.store.base import Store
    from awb_common.store.types import Operator

from awb_common.admin import platform_settings as platset

_TZ = ZoneInfo("Asia/Shanghai")

WINDOW_SEC = 5 * 3600

# 客户端识别「这条是额度拒发」用的字面量,必须与桌面 ``maker-cc-manager/src/protocol.ts``
# 的 ``QUOTA_EXCEEDED_ERROR_CODE`` 逐字相同。两个引擎的桥都从这里取,不要再各写一份。
QUOTA_EXCEEDED_CODE = "QUOTA_EXCEEDED"


class TokenQuotaError(Exception):
    """本档额度已用尽；带稳定机器码，桌面按 message 直接提示用户。"""

    def __init__(self, message: str, code: str = "token_quota_exceeded") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


def resolved_limit(op: "Operator") -> int | None:
    """本账号每档 5 小时的 token 上限；None = 不限。

    个人覆盖（``operators.token_quota_5h``）优先：0 = 不限，>0 = 自定义，
    NULL = 跟随全局默认值。全局默认值 0 同样是不限。
    """
    raw = getattr(op, "token_quota_5h", None)
    if raw is not None:
        try:
            n = int(raw)
        except (TypeError, ValueError):
            n = 0
        if n > 0:
            return n
        return None
    n = platset.token_quota_5h()
    return n if n > 0 else None


def current_window(snapshot: dict[str, Any] | None = None) -> tuple[str, int | None]:
    """当前这一档的 (起点 ISO, 重置时刻 epoch 秒)。

    ``snapshot`` 是调用方已经拿到的订阅快照，传进来就用它；不传只读缓存，
    绝不为此发网络请求。取不到就退化成最近 5 小时滚动窗口，重置时刻为 None。
    """
    now = datetime.now(_TZ)
    resets_at = _snapshot_resets_at(snapshot)
    if resets_at is not None:
        start = datetime.fromtimestamp(resets_at, _TZ) - timedelta(seconds=WINDOW_SEC)
        # 脏数据可能把重置点推到很远的未来/过去，落在合理区间才认。
        if start <= now < start + timedelta(seconds=WINDOW_SEC):
            return start.isoformat(timespec="seconds"), resets_at
    return (now - timedelta(seconds=WINDOW_SEC)).isoformat(timespec="seconds"), None


def _snapshot_resets_at(snapshot: dict[str, Any] | None) -> int | None:
    if snapshot is None:
        try:
            from awb_common.engine import engine_auth

            # 只读缓存：额度判定在发消息的热路径上，不能等一次外部 HTTP。
            snapshot = engine_auth.cached_subscription_usage_snapshot()
        except Exception:
            return None
    if not isinstance(snapshot, dict) or not snapshot.get("available"):
        return None
    five = snapshot.get("fiveHour")
    if not isinstance(five, dict):
        return None
    try:
        value = int(five.get("resetsAt"))
    except (TypeError, ValueError):
        return None
    return value if value > 0 else None


def status(
    op: "Operator",
    store: "Store",
    *,
    snapshot: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """本档用量快照。桌面卡片和管理端共用同一口径。"""
    limit = resolved_limit(op)
    window_start, resets_at = current_window(snapshot)
    used = store.token_usage_since(op.id, window_start)
    return {
        "limit": limit,
        "used": used,
        "windowStart": window_start,
        "resetsAt": resets_at,
        "utilization": round(used * 100.0 / limit, 1) if limit else None,
        "exceeded": bool(limit and used >= limit),
    }


def ensure_can_send(op: "Operator", store: "Store") -> None:
    """超额就拒发新消息；未配上限时是空操作。"""
    limit = resolved_limit(op)
    if not limit:
        return
    window_start, resets_at = current_window()
    used = store.token_usage_since(op.id, window_start)
    if used < limit:
        return
    raise TokenQuotaError(
        f"本档 token 额度已用完（{used:,} / {limit:,}）{_reset_hint(resets_at)}，"
        "请等待额度重置或联系管理员调整上限"
    )


def _reset_hint(resets_at: int | None) -> str:
    if not resets_at:
        return ""
    return "，" + datetime.fromtimestamp(resets_at, _TZ).strftime("%H:%M") + " 重置"
