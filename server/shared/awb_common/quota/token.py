"""Per-operator token budget inside one 5-hour window.

同一份订阅由全节点共用，这里限的是「每一档 5 小时里，单个账号最多能烧多少
token」（A3，Node 唯一 quota tracker）。

状态不每次判定都去 SUM ``turns``：每个有上限的账号一个**记账桶**，状态放在
``platform_settings`` 的一个 JSON key 里（``usage.send_bucket.<operator_id>``，
含窗口起点 / 已用量 / 上限基准）。判定稳态只读内存中的桶状态做比较，**零 SQL**；
用量增量在记账提交后由 ``record()`` 一次性并入；冷加载（桶不存在、窗口翻档或过期）
才做一次窗口 SUM。改上限不重建桶：窗口起点和已用量都留着，只换基准。

窗口有固定起点和固定结束点，起点怎么来分两种：

1. **跟订阅档走**：先看 Claude 订阅快照的 ``fiveHour.resetsAt``，没有就看 Codex
   订阅余量里 5 小时那一档的 ``reset_at``（引擎挂了账号池 ``subscription_pool``
   时那个引擎没有可对齐的档）。起点 = 重置点 - 5 小时。
2. **活动窗口**：两个引擎都给不出重置点时（网关模式、账号池、节点刚起还没拉过
   订阅余量），窗口在用户**真正发消息**那一刻开：``window_start`` = 这次发送的
   时刻，结束点 = 起点 + 5 小时。窗口内的用量都记进这一档，到点整档作废。用户
   不用就不开窗、也没有重置时间；闲置多久窗口都不往前推，过点后第一次发消息才
   以那一次的时刻开下一档。

只有发送闸 ``ensure_can_send`` 会开活动窗口。``status`` 和管理端列表只读：这一段
没有窗口就报 ``windowStart=None`` / ``resetsAt=None`` / ``used=0``，不会因为有人
打开额度面板就凭空长出一个窗口来。订阅档是权威窗口，那种情况下 ``status`` 会把桶
补建出来——窗口由订阅给定，不是凭空造的。

``record`` 只往**当前存着且未过期**的窗口里加，从不判断该不该开新窗：一轮跑过
窗口边界时那点用量留在旧窗口，不会重复计入新窗口（最多漏算一轮，不会双算）。

两个引擎共用一个桶：都在订阅模式时只能跟 Claude 那一档对齐；都在活动窗口模式时
窗口只按 operator 分，不按引擎分，所以天然是同一个窗口。

管理员可以「重置本档用量」（``reset``）：已用量清零、``counted_from`` 记成重置时刻，
窗口起点和重置时间都不动。之后冷加载只 SUM ``counted_from`` 之后的轮次，所以重启 /
缓存失效后被重置的用量也不会回来。翻档后新窗口起点晚于它，它就不起作用了。重置只动
这个桶，``turns`` 一行不删，用量统计不受影响。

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
from datetime import datetime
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
#: 窗口结束点由 ``window_start + WINDOW_SEC`` 推出来，不单独存。
BUCKET_KEY_PREFIX = "usage.send_bucket."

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
    """本档额度已用尽；带稳定机器码和这一档的重置时刻，桌面据此提示几点恢复。"""

    def __init__(self, message: str, code: str = "token_quota_exceeded", *, resets_at: int | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.resets_at = resets_at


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


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, _TZ).isoformat(timespec="seconds")


def _start_ts(bucket: "_Bucket") -> float | None:
    try:
        return datetime.fromisoformat(bucket.window_start).timestamp()
    except ValueError:
        return None


def _resets_at(bucket: "_Bucket") -> int | None:
    start = _start_ts(bucket)
    return int(start) + WINDOW_SEC if start is not None else None


def _expired(bucket: "_Bucket", now_ts: float) -> bool:
    """窗口结束点已过（或起点是脏数据）：这一档作废。"""
    start = _start_ts(bucket)
    return start is None or start + WINDOW_SEC <= now_ts


def _subscription_window(snapshot: dict[str, Any] | None, now_ts: float) -> tuple[str, int] | None:
    """订阅给出的权威档 (起点 ISO, 重置时刻 epoch 秒)；拿不到或不在有效区间就是 None。

    ``snapshot`` 是调用方已经拿到的 Claude 订阅快照，传进来就用它；不传只读缓存。
    Claude 那边给不出重置点（不在订阅模式 / 还没缓存 / 挂了账号池）时改看 Codex
    订阅余量的缓存。两边都绝不为此发网络请求或起进程。
    """
    for source in (lambda: _claude_resets_at(snapshot), _codex_resets_at):
        resets_at = source()
        if resets_at is None:
            continue
        # 过期缓存或脏数据会把重置点推到很远的未来/过去，落在合理区间才认。
        if resets_at - WINDOW_SEC <= now_ts < resets_at:
            return _iso(resets_at - WINDOW_SEC), resets_at
    return None


def reset_passed() -> bool:
    """缓存里的重置点已经过去（该刷新订阅余量拿下一档了）。只读缓存。"""
    now_ts = datetime.now(_TZ).timestamp()
    return any(r is not None and r <= now_ts for r in (_claude_resets_at(None), _codex_resets_at()))


def _claude_resets_at(snapshot: dict[str, Any] | None) -> int | None:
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

    ``window_start`` 是这一档的唯一判据：起点变了（订阅翻档 / 活动窗口过期重开）
    桶就作废、下次判定冷加载重建（重新 SUM 一次新窗口）。``limit_ref`` 只记录建桶
    时的上限基准，上限被改时**保留窗口和用量**、只换基准——改额度不该把窗口起点
    推到「现在」，更不该让已用量清零。
    """

    window_start: str
    used: int
    limit_ref: int
    #: 管理员重置本档用量的时刻；冷加载只 SUM 它之后的轮次。空 = 从窗口起点算。
    counted_from: str = ""


def _load_bucket(operator_id: str) -> _Bucket | None:
    raw = platset._unwrap(platset._read(bucket_key(operator_id)))
    if not isinstance(raw, dict):
        return None
    try:
        return _Bucket(
            window_start=str(raw.get("window_start") or ""),
            used=int(raw.get("used") or 0),
            limit_ref=int(raw.get("limit_ref") or 0),
            counted_from=str(raw.get("counted_from") or ""),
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
            "counted_from": bucket.counted_from,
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


def _read_cached(operator_id: str) -> _Bucket | None:
    with _BUCKET_LOCK:
        return _BUCKETS.get(operator_id)


def _cache_bucket(operator_id: str, bucket: _Bucket) -> None:
    with _BUCKET_LOCK:
        _BUCKETS[operator_id] = bucket


def _valid(bucket: "_Bucket", start_iso: str | None, now_ts: float) -> bool:
    """桶还算数吗：订阅档给的起点对得上，或者活动窗口还没过期。"""
    if start_iso is not None:
        return bucket.window_start == start_iso
    return not _expired(bucket, now_ts)


def _read_bucket(operator_id: str, now_ts: float) -> _Bucket | None:
    """只读：拿当前有效窗口的桶，**不建窗**。没有就是 None。"""
    bucket = _read_cached(operator_id)
    if bucket is None:
        bucket = _load_bucket(operator_id)
        if bucket is not None:
            _cache_bucket(operator_id, bucket)
    if bucket is None or _expired(bucket, now_ts):
        return None
    return bucket


def _ensure_bucket(
    store: "Store",
    operator_id: str,
    limit: int,
    *,
    snapshot: dict[str, Any] | None = None,
) -> _Bucket:
    """拿到这一档的桶，没有就**开窗**（只有发送闸和订阅档的 status 会走到这里）。

    订阅档权威时起点由订阅给定、只补建用量；否则用活动窗口：起点 = 现在，结束点
    = 现在 + 5 小时。活动窗口过期后不自动续一档空的，等下一次发送再开。

    singleflight 冷加载：并发首次判定只做一次窗口 SUM + 一次落库。双检——先查进程
    内缓存（快路径零锁零 SQL），miss 再拿**账号级**锁，锁内重查缓存与持久层，仍
    miss 才 SUM 初始化。SUM 是真实 MySQL I/O，必须在锁内，否则并发首次判定会各做
    一次。platform_settings 写是 upsert，锁竞争失败的一方最后写、值相同，不会双算。
    """
    now_ts = time.time()
    frozen = _subscription_window(snapshot, now_ts)
    start_iso = frozen[0] if frozen else None

    cached = _read_cached(operator_id)
    if cached is not None and _valid(cached, start_iso, now_ts):
        if cached.limit_ref == limit:
            return cached
        with _load_lock(operator_id):
            updated = replace(cached, limit_ref=limit)
            _save_bucket(operator_id, updated)
            return updated

    with _load_lock(operator_id):
        # 锁内重查：等锁期间别的线程可能已经把桶建好了。
        bucket = _read_cached(operator_id) or _load_bucket(operator_id)
        if bucket is not None and _valid(bucket, start_iso, now_ts):
            if bucket.limit_ref != limit:
                bucket = replace(bucket, limit_ref=limit)
                _save_bucket(operator_id, bucket)
            else:
                _cache_bucket(operator_id, bucket)
            return bucket
        if start_iso is None:
            start_iso = _iso(now_ts)  # 活动窗口：这一次使用就是窗口起点
            log.info("token quota window: no subscription reset point, opened activity window operator=%s start=%s",
                     operator_id, start_iso)
        # 本档被管理员重置过（桶因订阅重置点抖动等原因重建时）：只算重置之后的
        counted_from = bucket.counted_from if bucket is not None and _later(bucket.counted_from, start_iso) else ""
        bucket = _Bucket(
            window_start=start_iso,
            used=_window_usage(store, operator_id, counted_from or start_iso),
            limit_ref=limit,
            counted_from=counted_from,
        )
        _save_bucket(operator_id, bucket)
        return bucket


def _later(a: str, b: str) -> bool:
    try:
        return bool(a) and datetime.fromisoformat(a) > datetime.fromisoformat(b)
    except ValueError:
        return False


def reset(op: "Operator") -> dict[str, Any]:
    """管理员重置本档用量：已用量清零，窗口起点和重置时间不动。

    这一段没有有效窗口（没用过 / 已过期）时什么都不改，``used_before=0``。返回重置前
    的快照，控制面据此写重置记录。
    """
    now_ts = time.time()
    with _load_lock(op.id):
        bucket = _read_cached(op.id) or _load_bucket(op.id)
        if bucket is None or _expired(bucket, now_ts):
            return {"used_before": 0, "limit": resolved_limit(op), "window_start": None, "resets_at": None}
        _save_bucket(op.id, replace(bucket, used=0, counted_from=_iso(now_ts)))
    log.info("token quota reset by admin operator=%s used_before=%s window_start=%s", op.id, bucket.used, bucket.window_start)
    return {
        "used_before": bucket.used,
        "limit": resolved_limit(op),
        "window_start": bucket.window_start,
        "resets_at": _resets_at(bucket),
    }


def invalidate(operator_id: str) -> None:
    """丢掉一个账号的桶缓存（额度被改 / 测试隔离用）。下次判定走冷加载。

    账号锁**不**清：持锁线程可能正拿着它做 SUM，清掉再新建会让两个线程同时进临界区。
    锁对象按账号复用、账号数有界（几十个），不必回收。
    """
    _drop_bucket(operator_id)


def exceeded_message(used: int, limit: int, resets_at: int | None) -> str:
    """超额提示（发送闸拒发和节点叫停共用同一句）。"""
    return (
        f"本档 token 额度已用完（{used:,} / {limit:,}）{_reset_hint(resets_at)}，"
        "请等待额度重置或联系管理员调整上限"
    )


def ensure_can_send(op: "Operator", store: "Store") -> None:
    """超额就拒发新消息；未配上限时是空操作。

    放行时会为活动窗口开档（订阅档已给定时只补建用量）。稳态只读内存桶比较，
    零 SQL；冷加载 / 窗口翻转 / 过期重开各做一次窗口 SUM。
    """
    limit = resolved_limit(op)
    if not limit:
        return
    bucket = _ensure_bucket(store, op.id, limit)
    if bucket.used < limit:
        return
    resets_at = _resets_at(bucket)
    raise TokenQuotaError(
        exceeded_message(bucket.used, limit, resets_at),
        resets_at=resets_at,
    )


def check_exceeded(op: "Operator", store: "Store") -> tuple[str, int | None] | None:
    """**只读**判定：超额返回 ``(提示文案, 重置时刻 epoch 秒)``，否则 None。

    节点每轮记账后叫停在跑的轮次用它——那不是「发消息」，不该替账号开新窗口。
    没有活动窗口（这一段没用过 / 已过期）就当没超额：那一档已经结束，没有东西可停。
    """
    limit = resolved_limit(op)
    if not limit:
        return None
    bucket = _read_bucket(op.id, time.time())
    if bucket is None or bucket.used < limit:
        return None
    resets_at = _resets_at(bucket)
    return exceeded_message(bucket.used, limit, resets_at), resets_at


def record(op: "Operator", *, tokens: int) -> None:
    """节点记账提交后并入桶用量。

    只往**当前存着且未过期**的窗口里加，不判断该不该开新窗：一轮跑过窗口边界就
    不再计入（旧档的用量不该顶到新档，新档冷加载的 SUM 会算对）。没桶（这轮发送
    没经过判定，或状态被清）同样丢弃，下次判定冷加载 SUM 会算对。

    读-改-写在**账号级锁**里做：并发记账（多轮同时收尾）各自读旧值再写回会丢掉
    中间那些增量。锁与冷加载共用，避免「记账写回」与「冷加载重建」交叉。
    """
    tokens = max(0, int(tokens or 0))
    if tokens <= 0:
        return
    if not resolved_limit(op):
        return
    now_ts = time.time()
    with _load_lock(op.id):
        bucket = _read_cached(op.id) or _load_bucket(op.id)
        if bucket is None or _expired(bucket, now_ts):
            return
        _save_bucket(op.id, replace(bucket, used=bucket.used + tokens))


def status(
    op: "Operator",
    store: "Store",
    *,
    snapshot: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """本档用量快照。桌面卡片和管理端共用一个口径。

    **不建窗**：没有活动窗口时 ``windowStart`` / ``resetsAt`` 都是 None、``used`` 是
    0——这一段根本没窗口，不该因为打开面板就长出一个来。订阅档是权威窗口，那种
    情况下会把桶补建出来（窗口由订阅给定）。
    """
    limit = resolved_limit(op)
    bucket: _Bucket | None = None
    if limit:
        now_ts = time.time()
        if _subscription_window(snapshot, now_ts) is not None:
            bucket = _ensure_bucket(store, op.id, limit, snapshot=snapshot)
        else:
            bucket = _read_bucket(op.id, now_ts)
    used = bucket.used if bucket else 0
    return {
        "limit": limit,
        "used": used,
        "windowStart": bucket.window_start if bucket else None,
        "resetsAt": _resets_at(bucket) if bucket else None,
        "utilization": round(used * 100.0 / limit, 1) if limit else None,
        "exceeded": bool(limit and used >= limit),
    }


def _reset_hint(resets_at: int | None) -> str:
    if not resets_at:
        return ""
    return "，" + datetime.fromtimestamp(resets_at, _TZ).strftime("%H:%M") + " 重置"
