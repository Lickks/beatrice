"""Per-operator token budget inside one 5-hour subscription window.

同一份订阅由全节点共用，这里限的是「每一档 5 小时里，单个账号最多能烧多少
token」（A3，Node 唯一 quota tracker）。

状态不再每次判定都去 SUM ``turns``：每个有上限的账号一个**记账桶**，状态放在
``platform_settings`` 的一个 JSON key 里（``usage.send_bucket.<operator_id>``，
含窗口起点 / 已用量 / 上限基准）。判定稳态只读内存中的桶状态做比较，**零 SQL**；
用量增量在记账提交后由 ``record()`` 一次性并入；冷加载（桶不存在、窗口翻转、
额度被改）才各做一次窗口 SUM。窗口跟共享订阅的 5 小时档对齐：先看 Claude 订阅
快照的 ``fiveHour.resetsAt``，没有就看 Codex 订阅余量里 5 小时那一档的
``reset_at``。引擎挂了账号池（``subscription_pool``，多个订阅账号各有各的档）时
这个引擎没有可对齐的档。订阅档是整档清零的：重置点一过、节点还没拿到下一档（缓存
还没刷新，或者新一档要等有人发消息才开始），新一档就从最近那个重置点起算。连重置点都不知道
（网关模式、节点刚起还没拉过订阅余量）才退化成最近 5 小时滚动窗口，起点按 10 分钟
取整，桶在 10 分钟里保持有效。两个引擎共用一个桶，所以都在订阅模式时只能跟 Claude
那一档对齐。订阅余量由节点自己按需刷新（见 ``awb_node.quota_stop.WindowRefresher``）。

桶状态放在 platform_settings 而不是新表，是刻意的：单节点单进程内自洽（进程内
cache + 写穿），迁移/重启/换节点走冷加载重建，不需要跨进程一致性，也就不需要
新的 SQL 迁移。``operators.usage_send_bucket_id`` 指针列留给未来若需要把桶状态
挪进独立表时定位行——当前实现用不上它，不为用而用。

拦截点在各引擎的桥上,拦的都是「会新建会话 / 会开一轮真正调模型」的请求:
Claude 是 ``query/start`` / ``query/send``,Codex 是 ``thread/start`` /
``turn/start``。超额后发不出新消息。已经在跑的轮次(goal、后台子 agent、长轮)
不经过发送,由节点每轮入账后叫停(见 ``awb_node.quota_stop``),最多超出一个入账
间隔的用量。

Codex 侧为什么连 ``thread/start`` 一起拦:那个方法凭空建 thread,而没跑过轮的
thread 磁盘上没有 rollout,``thread/archive`` 会报 ``no rollout found`` 清不掉
(2026-09 实测)。只在 ``turn/start`` 拦的话,额度用尽时新建任务会先建出一个谁也
回收不掉、下次 resume 还永久报错的空 thread。
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo

if TYPE_CHECKING:
    from awb_common.store.base import Store
    from awb_common.store.types import Operator

from awb_common.admin import platform_settings as platset

_TZ = ZoneInfo("Asia/Shanghai")

log = logging.getLogger("awb.quota")

WINDOW_SEC = 5 * 3600

# 客户端识别「这条是额度拒发」用的字面量,必须与桌面 ``maker-cc-manager/src/protocol.ts``
# 的 ``QUOTA_EXCEEDED_ERROR_CODE`` 逐字相同。两个引擎的桥都从这里取,不要再各写一份。
QUOTA_EXCEEDED_CODE = "QUOTA_EXCEEDED"

#: 桶状态在 platform_settings 的 key 前缀。完整 key =
#: ``usage.send_bucket.<operator_id>``；值 JSON：``{window_start, used, limit_ref}``。
BUCKET_KEY_PREFIX = "usage.send_bucket."

#: 滚动窗口起点的取整粒度（分钟），与节点记账的 10 分钟合并粒度一致。
ROLLING_STEP_MIN = 10

#: 最近见过的订阅重置点（epoch 秒）落在 platform_settings 的 key。
LAST_RESET_KEY = "usage.window_last_reset"
_last_reset = 0

#: 退化成滚动窗口的提示最多这么久打一条（额度判定在发消息的热路径上）。
ROLLING_LOG_GAP_SEC = 600.0
_last_rolling_log = 0.0

#: 进程内桶缓存（写穿）：send 热路径判定只读这里，不碰 SQL。
_BUCKETS: dict[str, "_Bucket"] = {}
_BUCKET_LOCK = threading.Lock()

#: 每个 operator 一把冷加载锁。``_BUCKET_LOCK`` 只护住字典本身（毫秒级），
#: 窗口 SUM 是真实 MySQL I/O（可几十毫秒），必须放在**账号级**锁里串行化——
#: 否则并发首次判定会各做一次 SUM，singleflight 名存实亡。按账号分锁而不是一把
#: 全局锁：一个账号的冷加载不该挡住其他账号的热路径判定。
_LOAD_LOCKS: dict[str, threading.Lock] = {}


def _load_lock(operator_id: str) -> threading.Lock:
    with _BUCKET_LOCK:
        lock = _LOAD_LOCKS.get(operator_id)
        if lock is None:
            lock = threading.Lock()
            _LOAD_LOCKS[operator_id] = lock
        return lock


class TokenQuotaError(Exception):
    """本档额度已用尽；带稳定机器码，桌面按 message 直接提示用户。"""

    def __init__(self, message: str, code: str = "token_quota_exceeded") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


def resolved_limit(op: "Operator") -> int | None:
    """本账号每档 5 小时的 token 上限；None = 不限。

    个人覆盖（``operators.token_quota_5h``）优先：0 = 不限，>0 = 自定义，
    NULL = 跟随默认值。数字员工（``kind='ai'``）先看数字员工默认值，没设再跟全局默认值；
    默认值 0 同样是不限。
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
    if op.kind == "ai":
        employee = platset.employee_token_quota_5h()
        if employee is not None:
            return employee if employee > 0 else None
    n = platset.token_quota_5h()
    return n if n > 0 else None


def current_window(snapshot: dict[str, Any] | None = None) -> tuple[str, int | None]:
    """当前这一档的 (起点 ISO, 重置时刻 epoch 秒)。

    ``snapshot`` 是调用方已经拿到的 Claude 订阅快照，传进来就用它；不传只读缓存。
    Claude 那边给不出重置点（不在订阅模式 / 还没缓存）时改看 Codex 订阅余量的缓存。
    两边都绝不为此发网络请求或起进程。当前档的重置点不知道、但最近一个重置点过去
    还不到 5 小时，就从那个点起算，重置时刻为 None。都没有才退化成滚动窗口。
    """
    now = datetime.now(_TZ)
    now_ts = now.timestamp()
    passed: list[int] = []
    for source in (lambda: _snapshot_resets_at(snapshot), _codex_resets_at):
        resets_at = source()
        if resets_at is None:
            continue
        # 过期缓存或脏数据会把重置点推到很远的未来/过去，落在合理区间才认。
        if resets_at - WINDOW_SEC <= now_ts < resets_at:
            _remember_reset(resets_at)
            start = datetime.fromtimestamp(resets_at - WINDOW_SEC, _TZ)
            return start.isoformat(timespec="seconds"), resets_at
        passed.append(resets_at)
    recent = [r for r in (*passed, last_reset()) if r and r <= now_ts < r + WINDOW_SEC]
    if recent:
        return datetime.fromtimestamp(max(recent), _TZ).isoformat(timespec="seconds"), None
    _log_rolling()
    start = now - timedelta(seconds=WINDOW_SEC)
    start = start.replace(minute=start.minute - start.minute % ROLLING_STEP_MIN, second=0, microsecond=0)
    return start.isoformat(timespec="seconds"), None


def _log_rolling() -> None:
    global _last_rolling_log
    mono = time.monotonic()
    if _last_rolling_log and mono - _last_rolling_log < ROLLING_LOG_GAP_SEC:
        return
    _last_rolling_log = mono
    log.info(
        "token quota window: no subscription reset point known (no snapshot, no recent reset), "
        "falling back to rolling 5h window"
    )


def _remember_reset(resets_at: int) -> None:
    global _last_reset
    if resets_at > _last_reset:
        _last_reset = resets_at


def _persisted_reset() -> int:
    try:
        return int(platset._unwrap(platset._read(LAST_RESET_KEY)) or 0)
    except (TypeError, ValueError):
        return 0


def last_reset() -> int | None:
    """见过的最近一个重置点（进程内的和落库的取大）；节点重启后靠落库那份接上。"""
    return max(_last_reset, _persisted_reset()) or None


def save_last_reset() -> None:
    """把进程内见过的最近重置点落库（节点定时调，一档最多写一次）。"""
    if _last_reset > _persisted_reset():
        platset._write(LAST_RESET_KEY, _last_reset, actor="quota-tracker")


def reset_passed() -> bool:
    """缓存里的重置点已经过去（该刷新订阅余量拿下一档了）。只读缓存。"""
    now_ts = datetime.now(_TZ).timestamp()
    return any(r is not None and r <= now_ts for r in (_snapshot_resets_at(None), _codex_resets_at()))


def _snapshot_resets_at(snapshot: dict[str, Any] | None) -> int | None:
    from awb_common.engine import ENGINE_CLAUDE, subscription_pool

    if subscription_pool.pooled(ENGINE_CLAUDE):
        return None  # 多个订阅账号各有各的 5 小时档，没有一个能代表全节点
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


def _codex_resets_at() -> int | None:
    """Codex 订阅余量缓存里 5 小时那一档的重置时刻；网关模式下缓存在切模式时已清空。"""
    try:
        from awb_common.engine import ENGINE_CODEX, codex_auth, subscription_pool

        if subscription_pool.pooled(ENGINE_CODEX):
            return None
        usage = codex_auth.cached_usage_snapshot()
    except Exception:
        return None
    limits = (usage or {}).get("rate_limit") or {}
    for w in (limits.get("primary_window"), limits.get("secondary_window")):
        if not isinstance(w, dict) or w.get("limit_window_seconds") != WINDOW_SEC:
            continue
        try:
            value = int(w.get("reset_at"))
        except (TypeError, ValueError):
            continue
        if value > 0:
            return value
    return None


def bucket_key(operator_id: str) -> str:
    return BUCKET_KEY_PREFIX + operator_id


@dataclass(frozen=True)
class _Bucket:
    """一个账号当前 5 小时档的记账状态。

    ``window_start`` 与 ``limit_ref`` 是有效性判据：窗口翻转或额度被改，桶作废、
    下次判定冷加载重建（重新 SUM 一次新窗口）。
    """

    window_start: str
    used: int
    limit_ref: int


def _load_bucket(operator_id: str) -> _Bucket | None:
    raw = platset._unwrap(platset._read(bucket_key(operator_id)))
    if not isinstance(raw, dict):
        return None
    try:
        return _Bucket(
            window_start=str(raw.get("window_start") or ""),
            used=int(raw.get("used") or 0),
            limit_ref=int(raw.get("limit_ref") or 0),
        )
    except (TypeError, ValueError):
        return None


def _save_bucket(operator_id: str, bucket: _Bucket) -> None:
    """写穿：先落库再更新进程内缓存。冷加载只写一次，``record`` 每轮一次。"""
    platset._write(
        bucket_key(operator_id),
        {
            "window_start": bucket.window_start,
            "used": bucket.used,
            "limit_ref": bucket.limit_ref,
        },
        actor="quota-tracker",
    )
    with _BUCKET_LOCK:
        _BUCKETS[operator_id] = bucket


def _drop_bucket(operator_id: str) -> None:
    with _BUCKET_LOCK:
        _BUCKETS.pop(operator_id, None)


def _window_usage(store: "Store", operator_id: str, window_start: str) -> int:
    # SUM 失败直接上抛：宁可下次判定重算，也不要把桶记成 0（记 0 会让本窗口额度闸失效）。
    return int(store.token_usage_since(operator_id, window_start))


def _valid_bucket(bucket: _Bucket | None, window_start: str, limit: int) -> _Bucket | None:
    """桶还有效吗：窗口没翻、上限基准没变。变了就不算数，调用方要重建。"""
    if bucket is None:
        return None
    if bucket.window_start != window_start or bucket.limit_ref != limit:
        return None
    return bucket


def _ensure_bucket(
    store: "Store", operator_id: str, window_start: str, limit: int
) -> _Bucket:
    """singleflight 冷加载：并发首次判定只做一次窗口 SUM + 一次落库。

    双检：先查进程内缓存（快路径零锁零 SQL），miss 再拿**账号级**锁，锁内重查
    缓存与持久层，仍 miss 才 SUM 初始化。SUM 是真实 MySQL I/O，必须在锁内——
    放在锁外并发首次判定会各做一次，singleflight 就没了。platform_settings 写是
    upsert，锁竞争失败的一方最后写、值相同，不会双算。
    """
    cached = _valid_bucket(_read_cached(operator_id), window_start, limit)
    if cached is not None:
        return cached
    with _load_lock(operator_id):
        # 锁内重查：等锁期间别的线程可能已经把桶建好了。
        cached = _valid_bucket(_read_cached(operator_id), window_start, limit)
        if cached is not None:
            return cached
        persisted = _load_bucket(operator_id)
        if _valid_bucket(persisted, window_start, limit) is not None:
            with _BUCKET_LOCK:
                _BUCKETS[operator_id] = persisted  # type: ignore[arg-type]
            return persisted  # type: ignore[return-value]
        used = _window_usage(store, operator_id, window_start)
        bucket = _Bucket(window_start=window_start, used=used, limit_ref=limit)
        _save_bucket(operator_id, bucket)
        return bucket


def _read_cached(operator_id: str) -> _Bucket | None:
    with _BUCKET_LOCK:
        return _BUCKETS.get(operator_id)


def invalidate(operator_id: str) -> None:
    """丢掉一个账号的桶缓存（额度被改 / 测试隔离用）。下次判定走冷加载。

    账号锁**不**清：持锁线程可能正拿着它做 SUM，清掉再新建会让两个线程同时进临界区。
    锁对象按账号复用、账号数有界（几十个），不必回收。
    """
    _drop_bucket(operator_id)


def ensure_can_send(op: "Operator", store: "Store") -> None:
    """超额就拒发新消息；未配上限时是空操作。

    稳态只读内存桶比较，零 SQL；冷加载 / 窗口翻转 / 额度修改各做一次窗口 SUM。
    """
    limit = resolved_limit(op)
    if not limit:
        return
    window_start, resets_at = current_window()
    bucket = _ensure_bucket(store, op.id, window_start, limit)
    if bucket.used < limit:
        return
    raise TokenQuotaError(
        f"本档 token 额度已用完（{bucket.used:,} / {limit:,}）{_reset_hint(resets_at)}，"
        "请等待额度重置或联系管理员调整上限"
    )


def record(
    op: "Operator",
    store: "Store",
    *,
    tokens: int,
    window_start: str,
) -> None:
    """一轮记账提交后并入桶用量（usage_report 的落库侧调用）。

    条件增量：桶窗口仍是提交时判定用的窗口才累加；窗口在轮次进行期间翻转的话
    丢弃这次增量（新窗口的 SUM 里根本没有这轮用量，冷加载会算对）。

    读-改-写在**账号级锁**里做：并发记账（多轮同时收尾）各自读旧值再写回会丢掉
    中间那些增量。锁与冷加载共用，避免「记账写回」与「冷加载重建」交叉。
    """
    tokens = max(0, int(tokens or 0))
    if tokens <= 0:
        return
    limit = resolved_limit(op)
    if not limit:
        return
    with _load_lock(op.id):
        bucket = _read_cached(op.id)
        if bucket is None:
            bucket = _load_bucket(op.id)
        if bucket is None or bucket.window_start != window_start:
            # 没桶（本轮 send 没经过判定，或状态被清）或窗口已翻：下次判定冷加载。
            return
        _save_bucket(op.id, replace(bucket, used=bucket.used + tokens))


def status(
    op: "Operator",
    store: "Store",
    *,
    snapshot: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """本档用量快照。桌面卡片和管理端共用同一口径。

    走同一个桶机制：status 的读也是一次可能的冷加载 + 稳态内存读。
    """
    limit = resolved_limit(op)
    window_start, resets_at = current_window(snapshot)
    if not limit:
        return {
            "limit": None,
            "used": 0,
            "windowStart": window_start,
            "resetsAt": resets_at,
            "utilization": None,
            "exceeded": False,
        }
    bucket = _ensure_bucket(store, op.id, window_start, limit)
    used = bucket.used
    return {
        "limit": limit,
        "used": used,
        "windowStart": window_start,
        "resetsAt": resets_at,
        "utilization": round(used * 100.0 / limit, 1) if limit else None,
        "exceeded": bool(limit and used >= limit),
    }


def _reset_hint(resets_at: int | None) -> str:
    if not resets_at:
        return ""
    return "，" + datetime.fromtimestamp(resets_at, _TZ).strftime("%H:%M") + " 重置"
