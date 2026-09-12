from __future__ import annotations

import copy
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Protocol

from awb_common.engine import DEFAULT_ENGINE, VALID_ENGINES


MODEL_CATALOG_SNAPSHOT_KEY = "model.catalog.snapshot"
MODEL_CATALOG_SNAPSHOT_TTL_SECONDS = 300
MODE_GATEWAY = "gateway"
MODE_SUBSCRIPTION = "claude_subscription"
VALID_MODES = (MODE_GATEWAY, MODE_SUBSCRIPTION)

# engine 是与 mode 正交的另一个维度：mode 是平台级的单一运行时开关（同一时刻
# 全平台只处在一种模式），engine 不是——两个引擎同时跑，一个管理员可能同时想
# 看 Claude 和 Codex 各自的目录。因此 engine 不像 mode 那样走 current_mode()
# 运行时回调，而是构造时固定在实例上（见 ModelCatalogSnapshotManager.engine）：
# 每个引擎一份独立的 manager 实例，共享同一份 store，互不覆盖对方的桶。
# 取值本身在 awb_common.engine，两个角色共用。


class SnapshotStore(Protocol):
    def get_platform_setting(self, key: str) -> Any | None: ...
    def set_platform_setting(self, key: str, value: Any, *, updated_by: str | None = None) -> None: ...


class ModelCatalogSnapshotError(RuntimeError):
    pass


def infer_catalog_mode(catalog: Any) -> str | None:
    """Map a stored catalog payload to gateway | claude_subscription."""
    if not isinstance(catalog, dict):
        return None
    mode = str(catalog.get("auth_mode") or "").strip().lower()
    if mode in VALID_MODES:
        return mode
    source = str(catalog.get("source") or "").strip().lower()
    if source.startswith(("anthropic", "subscription", "static")):
        return MODE_SUBSCRIPTION
    if source.startswith(("gateway", "fallback")):
        return MODE_GATEWAY
    return None


#: 「上游真的回答了」的目录 source。只有这类目录里没有某个模型，才能理解为上游
#: 把它下架了。其余 source 都是降级产物，目录内容不足以下结论：
#:
#: - ``unavailable``：网关不可达，目录为空
#: - ``gateway-stale`` / ``*-stale``：拿上一次缓存顶上来的
#: - ``static`` / ``static:<err>``：订阅模式官方目录拉不到，回落到内置静态列表
#: - ``subscription-unconfigured``：订阅模式还没有目录
#:
#: 用白名单而不是「排除掉几个已知的坏 source」：以后新加一种降级说法，漏改这里
#: 只是让那个新值不被当权威；写成黑名单则会把它默认当权威。
_AUTHORITATIVE_CATALOG_SOURCES = frozenset({"gateway", "anthropic"})


def catalog_read_is_authoritative(catalog: Any) -> bool:
    """这份目录是不是「真读到上游」的结果（决定它能否代表上游现状）。"""
    if not isinstance(catalog, dict):
        return False
    source = str(catalog.get("source") or "").strip().lower()
    return source in _AUTHORITATIVE_CATALOG_SOURCES


def infer_catalog_engine(catalog: Any) -> str | None:
    """Map a stored catalog payload to claude | codex.

    ``None`` when the payload does not self-describe a valid engine — legacy
    data written before this dimension existed, or a malformed fetch. Callers
    treat ``None`` as "assume it belongs to whichever engine this manager
    instance serves" (see ``ModelCatalogSnapshotManager._refresh_once``), not
    as "silently show it as claude" — the two are different call sites with
    different correctness requirements.
    """
    if not isinstance(catalog, dict):
        return None
    engine = str(catalog.get("engine") or "").strip().lower()
    return engine if engine in VALID_ENGINES else None


class ModelCatalogSnapshotManager:
    """Persist last-success catalogs per auth mode; never serve the other mode."""

    def __init__(
        self,
        store: SnapshotStore,
        fetch_catalog: Callable[[], tuple[Any, str]],
        *,
        ttl_seconds: int = MODEL_CATALOG_SNAPSHOT_TTL_SECONDS,
        now: Callable[[], datetime] | None = None,
        current_mode: Callable[[], str] | None = None,
        engine: str = DEFAULT_ENGINE,
    ) -> None:
        self.store = store
        self.fetch_catalog = fetch_catalog
        self.ttl_seconds = ttl_seconds
        self._now = now or (lambda: datetime.now(timezone.utc))
        self._current_mode = current_mode or (lambda: MODE_GATEWAY)
        # 固定在实例上,不是每次调用传参——见上面 ENGINE_* 常量旁的说明。
        self.engine = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
        self._lock = threading.Lock()
        self._loading = False
        self._idle = threading.Event()
        self._idle.set()

    def get(self) -> dict[str, Any]:
        mode = self._mode()
        state = self._load_state()
        snapshot = self._bucket(state, mode, self.engine)
        if self._is_stale(snapshot) or not self._matches_mode(snapshot, mode):
            self.refresh_background()
            state = self._load_state()
            snapshot = self._bucket(state, mode, self.engine)
        return self._response(snapshot, mode)

    def refresh(self) -> dict[str, Any]:
        mode = self._mode()
        with self._lock:
            owner = not self._loading
            if owner:
                self._loading = True
                self._idle.clear()
        if not owner:
            self._idle.wait()
            snapshot = self._bucket(self._load_state(), mode, self.engine)
            if snapshot.get("last_error") and (
                self._is_stale(snapshot) or not self._matches_mode(snapshot, mode)
            ):
                raise ModelCatalogSnapshotError(str(snapshot["last_error"]))
            return self._response(snapshot, mode)
        try:
            self._refresh_once()
        finally:
            self._finish_refresh()
        return self._response(self._bucket(self._load_state(), mode, self.engine), mode)

    def refresh_background(self) -> bool:
        with self._lock:
            if self._loading:
                return False
            self._loading = True
            self._idle.clear()
            thread = threading.Thread(
                target=self._background_refresh,
                name="model-catalog-refresh",
                daemon=True,
            )
            thread.start()
            return True

    def mark_stale(self) -> None:
        mode = self._mode()
        state = self._load_state()
        snapshot = self._bucket(state, mode, self.engine)
        snapshot["stale"] = True
        self._put_bucket(state, mode, self.engine, snapshot)
        self._save_state(state, updated_by="runtime-config")
        self.refresh_background()

    def wait_for_idle(self, timeout: float | None = None) -> None:
        self._idle.wait(timeout)

    def _background_refresh(self) -> None:
        try:
            self._refresh_once()
        except Exception:
            pass
        finally:
            self._finish_refresh()

    def _finish_refresh(self) -> None:
        with self._lock:
            self._loading = False
            self._idle.set()

    def _refresh_once(self) -> None:
        mode = self._mode()
        try:
            catalog, node_id = self.fetch_catalog()
            catalog = self._without_secrets(catalog)
            fetched_mode = infer_catalog_mode(catalog)
            # 缺失 engine 标注按"这就是我这个实例要的引擎"解释(与历史数据 /
            # 手工构造 payload 的向后兼容——engine 维度上线前平台只跑 Claude)。
            # 但显式标了别的引擎就必须当真:那不是缺失,是接错了源。
            fetched_engine = infer_catalog_engine(catalog) or self.engine
            now = self._utc_now()
            state = self._load_state()
            if fetched_mode is None:
                current = self._bucket(state, mode, self.engine)
                current.update(
                    stale=True,
                    last_error="refreshed catalog has no auth_mode or source",
                    last_error_at=now.isoformat(timespec="seconds"),
                )
                self._put_bucket(state, mode, self.engine, current)
                self._save_state(state, updated_by="model-catalog-refresh")
                return
            if fetched_engine != self.engine:
                # fetch_catalog() 返回了别的引擎的数据——这不是"取不到就退回自己"
                # 的运行时兜底,是调用方接错了源;如实记错误,绝不把它当成本实例
                # 的目录存下去(否则就是 claude/codex 目录串味)。
                current = self._bucket(state, mode, self.engine)
                current.update(
                    stale=True,
                    last_error=(
                        f"refreshed catalog is engine={fetched_engine}, "
                        f"this manager serves engine={self.engine}"
                    ),
                    last_error_at=now.isoformat(timespec="seconds"),
                )
                self._put_bucket(state, mode, self.engine, current)
                self._save_state(state, updated_by="model-catalog-refresh")
                return
            if not catalog_read_is_authoritative(catalog):
                # 降级产物（网关不可达 / 陈旧缓存 / 订阅静态回落）不是一份新目录：
                # 它只说明这次没读到上游。当成刷新失败处理 —— 保留上次成功目录、标
                # stale、记原因，**绝不覆盖**。覆盖了就会把「读不到」记成「上游把模型
                # 下架了」：空目录与上次目录的差集是全集，分组绑定会被一次网关抖动
                # 清空，而且下游没有任何回补依据。
                # 保留**当前模式**那个桶（我们对外服务的就是它）；只有在它还是空的时候
                # 才退回 fetched_mode 桶。反过来会让降级 payload 自报的模式把另一个
                # 模式的成功目录当成自己的存下来。
                current = self._bucket(state, mode, self.engine)
                if not current.get("catalog"):
                    current = self._bucket(state, fetched_mode, self.engine)
                reason = str(catalog.get("error") or "").strip() or str(
                    catalog.get("source") or "unknown"
                )
                current.update(
                    stale=True,
                    last_error=f"degraded catalog ({catalog.get('source')}): {reason}",
                    last_error_at=now.isoformat(timespec="seconds"),
                )
                self._put_bucket(state, mode, self.engine, current)
                self._save_state(state, updated_by="model-catalog-refresh")
                return
            # 刷新只落目录，不碰分组绑定 —— 绑定是管理员勾出来的意图，不是目录的
            # 投影，不能跟着一次目录刷新消失（New API 的 abilities 敢整表重建，是因为
            # 它的输入是 channel 配置而不是一次 live 拉取）。绑定里不在当期目录的 id
            # 由管理端在分组页现场比对出来、标成「已下架」，移除交给管理员取消勾选。
            self._put_bucket(
                state,
                fetched_mode,
                self.engine,
                {
                    "catalog": catalog,
                    "auth_mode": fetched_mode,
                    "fetched_at": now.isoformat(timespec="seconds"),
                    "expires_at": (now + timedelta(seconds=self.ttl_seconds)).isoformat(timespec="seconds"),
                    "node_id": node_id,
                    "stale": False,
                    "last_error": None,
                    "last_error_at": None,
                },
            )
            if fetched_mode != mode:
                current = self._bucket(state, mode, self.engine)
                current.update(
                    stale=True,
                    last_error=f"refreshed catalog is {fetched_mode}, current mode is {mode}",
                    last_error_at=now.isoformat(timespec="seconds"),
                )
                self._put_bucket(state, mode, self.engine, current)
            self._save_state(state, updated_by="model-catalog-refresh")
        except Exception as exc:
            state = self._load_state()
            snapshot = self._bucket(state, mode, self.engine)
            snapshot.update(
                stale=True,
                last_error=str(exc),
                last_error_at=self._utc_now().isoformat(timespec="seconds"),
            )
            self._put_bucket(state, mode, self.engine, snapshot)
            self._save_state(state, updated_by="model-catalog-refresh")
            raise

    def _response(self, snapshot: dict[str, Any], mode: str) -> dict[str, Any]:
        catalog = copy.deepcopy(snapshot.get("catalog"))
        mismatch = bool(catalog) and infer_catalog_mode(catalog) != mode
        if mismatch:
            catalog = {}
        stale = mismatch or self._is_stale(snapshot) or not catalog
        with self._lock:
            loading = self._loading
        return {
            "catalog": catalog if catalog else {},
            "catalog_meta": {
                "ready": bool(catalog) and not mismatch,
                "stale": stale,
                "loading": loading,
                "pending": stale,
                "auth_mode": mode,
                "engine": self.engine,
                "fetched_at": None if mismatch else snapshot.get("fetched_at"),
                "expires_at": None if mismatch else snapshot.get("expires_at"),
                "node_id": None if mismatch else snapshot.get("node_id"),
                "last_error": snapshot.get("last_error"),
                "last_error_at": snapshot.get("last_error_at"),
            },
        }

    def _mode(self) -> str:
        mode = str(self._current_mode() or MODE_GATEWAY).strip().lower()
        return mode if mode in VALID_MODES else MODE_GATEWAY

    def _load_state(self) -> dict[str, Any]:
        value = self.store.get_platform_setting(MODEL_CATALOG_SNAPSHOT_KEY)
        if not isinstance(value, dict):
            return {"by_mode": {}}
        if isinstance(value.get("by_mode"), dict):
            return copy.deepcopy(value)
        migrated = {"by_mode": {}}
        catalog = value.get("catalog")
        mode = infer_catalog_mode(catalog)
        if mode and catalog is not None:
            migrated["by_mode"][mode] = {
                "catalog": copy.deepcopy(catalog),
                "auth_mode": mode,
                "fetched_at": value.get("fetched_at"),
                "expires_at": value.get("expires_at"),
                "node_id": value.get("node_id"),
                "stale": bool(value.get("stale")),
                "last_error": value.get("last_error"),
                "last_error_at": value.get("last_error_at"),
            }
        return migrated

    def _save_state(self, state: dict[str, Any], *, updated_by: str) -> None:
        self.store.set_platform_setting(
            MODEL_CATALOG_SNAPSHOT_KEY,
            state,
            updated_by=updated_by,
        )

    @staticmethod
    def _bucket(state: dict[str, Any], mode: str, engine: str) -> dict[str, Any]:
        # by_mode 分桶不变;engine 是嵌进去的第二层——mode 仍是最外层,不新增
        # 一个平行的 by_engine 顶层结构。
        by_mode = state.get("by_mode")
        if not isinstance(by_mode, dict):
            return {}
        by_engine = by_mode.get(mode)
        if not isinstance(by_engine, dict):
            return {}
        bucket = by_engine.get(engine)
        return copy.deepcopy(bucket) if isinstance(bucket, dict) else {}

    @staticmethod
    def _put_bucket(state: dict[str, Any], mode: str, engine: str, snapshot: dict[str, Any]) -> None:
        by_mode = state.setdefault("by_mode", {})
        if not isinstance(by_mode, dict):
            by_mode = {}
            state["by_mode"] = by_mode
        by_engine = by_mode.setdefault(mode, {})
        if not isinstance(by_engine, dict):
            by_engine = {}
            by_mode[mode] = by_engine
        snapshot["auth_mode"] = mode
        by_engine[engine] = snapshot

    @staticmethod
    def _matches_mode(snapshot: dict[str, Any], mode: str) -> bool:
        return infer_catalog_mode(snapshot.get("catalog")) == mode

    def _is_stale(self, snapshot: dict[str, Any]) -> bool:
        if snapshot.get("catalog") is None or bool(snapshot.get("stale")):
            return True
        expires_at = self._parse_time(snapshot.get("expires_at"))
        return expires_at is None or expires_at <= self._utc_now()

    def _utc_now(self) -> datetime:
        return self._now().astimezone(timezone.utc)

    @staticmethod
    def _parse_time(value: Any) -> datetime | None:
        try:
            parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
        except (TypeError, ValueError):
            return None

    @classmethod
    def _without_secrets(cls, value: Any) -> Any:
        secret_keys = {
            "api_key",
            "gateway_api_key",
            "token",
            "access_token",
            "auth_token",
            "secret",
            "credential",
            "password",
        }
        if isinstance(value, dict):
            return {
                key: cls._without_secrets(item)
                for key, item in value.items()
                if str(key).lower() not in secret_keys
            }
        if isinstance(value, list):
            return [cls._without_secrets(item) for item in value]
        return copy.deepcopy(value)
