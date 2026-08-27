from __future__ import annotations

import copy
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Protocol


MODEL_CATALOG_SNAPSHOT_KEY = "model.catalog.snapshot"
MODEL_CATALOG_SNAPSHOT_TTL_SECONDS = 300
MODE_GATEWAY = "gateway"
MODE_SUBSCRIPTION = "claude_subscription"
VALID_MODES = (MODE_GATEWAY, MODE_SUBSCRIPTION)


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
    ) -> None:
        self.store = store
        self.fetch_catalog = fetch_catalog
        self.ttl_seconds = ttl_seconds
        self._now = now or (lambda: datetime.now(timezone.utc))
        self._current_mode = current_mode or (lambda: MODE_GATEWAY)
        self._lock = threading.Lock()
        self._loading = False
        self._idle = threading.Event()
        self._idle.set()

    def get(self) -> dict[str, Any]:
        mode = self._mode()
        state = self._load_state()
        snapshot = self._bucket(state, mode)
        if self._is_stale(snapshot) or not self._matches_mode(snapshot, mode):
            self.refresh_background()
            state = self._load_state()
            snapshot = self._bucket(state, mode)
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
            snapshot = self._bucket(self._load_state(), mode)
            if snapshot.get("last_error") and (
                self._is_stale(snapshot) or not self._matches_mode(snapshot, mode)
            ):
                raise ModelCatalogSnapshotError(str(snapshot["last_error"]))
            return self._response(snapshot, mode)
        try:
            self._refresh_once()
        finally:
            self._finish_refresh()
        return self._response(self._bucket(self._load_state(), mode), mode)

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
        snapshot = self._bucket(state, mode)
        snapshot["stale"] = True
        self._put_bucket(state, mode, snapshot)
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
            now = self._utc_now()
            state = self._load_state()
            if fetched_mode is None:
                current = self._bucket(state, mode)
                current.update(
                    stale=True,
                    last_error="refreshed catalog has no auth_mode or source",
                    last_error_at=now.isoformat(timespec="seconds"),
                )
                self._put_bucket(state, mode, current)
                self._save_state(state, updated_by="model-catalog-refresh")
                return
            self._put_bucket(
                state,
                fetched_mode,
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
                current = self._bucket(state, mode)
                current.update(
                    stale=True,
                    last_error=f"refreshed catalog is {fetched_mode}, current mode is {mode}",
                    last_error_at=now.isoformat(timespec="seconds"),
                )
                self._put_bucket(state, mode, current)
            self._save_state(state, updated_by="model-catalog-refresh")
        except Exception as exc:
            state = self._load_state()
            snapshot = self._bucket(state, mode)
            snapshot.update(
                stale=True,
                last_error=str(exc),
                last_error_at=self._utc_now().isoformat(timespec="seconds"),
            )
            self._put_bucket(state, mode, snapshot)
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
    def _bucket(state: dict[str, Any], mode: str) -> dict[str, Any]:
        by_mode = state.get("by_mode")
        if not isinstance(by_mode, dict):
            return {}
        bucket = by_mode.get(mode)
        return copy.deepcopy(bucket) if isinstance(bucket, dict) else {}

    @staticmethod
    def _put_bucket(state: dict[str, Any], mode: str, snapshot: dict[str, Any]) -> None:
        by_mode = state.setdefault("by_mode", {})
        if not isinstance(by_mode, dict):
            by_mode = {}
            state["by_mode"] = by_mode
        snapshot["auth_mode"] = mode
        by_mode[mode] = snapshot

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
