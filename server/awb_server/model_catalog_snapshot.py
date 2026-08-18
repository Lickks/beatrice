from __future__ import annotations

import copy
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Protocol


MODEL_CATALOG_SNAPSHOT_KEY = "model.catalog.snapshot"
MODEL_CATALOG_SNAPSHOT_TTL_SECONDS = 300


class SnapshotStore(Protocol):
    def get_platform_setting(self, key: str) -> Any | None: ...
    def set_platform_setting(self, key: str, value: Any, *, updated_by: str | None = None) -> None: ...


class ModelCatalogSnapshotError(RuntimeError):
    pass


class ModelCatalogSnapshotManager:
    """Persist the last successful model catalog and refresh it single-flight."""

    def __init__(
        self,
        store: SnapshotStore,
        fetch_catalog: Callable[[], tuple[Any, str]],
        *,
        ttl_seconds: int = MODEL_CATALOG_SNAPSHOT_TTL_SECONDS,
        now: Callable[[], datetime] | None = None,
    ) -> None:
        self.store = store
        self.fetch_catalog = fetch_catalog
        self.ttl_seconds = ttl_seconds
        self._now = now or (lambda: datetime.now(timezone.utc))
        self._lock = threading.Lock()
        self._loading = False
        self._idle = threading.Event()
        self._idle.set()

    def get(self) -> dict[str, Any]:
        snapshot = self._load()
        if self._is_stale(snapshot):
            self.refresh_background()
            snapshot = self._load()
        return self._response(snapshot)

    def refresh(self) -> dict[str, Any]:
        with self._lock:
            owner = not self._loading
            if owner:
                self._loading = True
                self._idle.clear()
        if not owner:
            self._idle.wait()
            snapshot = self._load()
            if snapshot.get("last_error") and self._is_stale(snapshot):
                raise ModelCatalogSnapshotError(str(snapshot["last_error"]))
            return self._response(snapshot)
        try:
            self._refresh_once()
        finally:
            self._finish_refresh()
        return self._response(self._load())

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
        snapshot = self._load()
        snapshot["stale"] = True
        self._save(snapshot, updated_by="runtime-config")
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
        try:
            catalog, node_id = self.fetch_catalog()
            now = self._utc_now()
            self._save(
                {
                    "catalog": self._without_secrets(catalog),
                    "fetched_at": now.isoformat(timespec="seconds"),
                    "expires_at": (now + timedelta(seconds=self.ttl_seconds)).isoformat(timespec="seconds"),
                    "node_id": node_id,
                    "stale": False,
                    "last_error": None,
                    "last_error_at": None,
                },
                updated_by="model-catalog-refresh",
            )
        except Exception as exc:
            snapshot = self._load()
            snapshot.update(
                stale=True,
                last_error=str(exc),
                last_error_at=self._utc_now().isoformat(timespec="seconds"),
            )
            self._save(snapshot, updated_by="model-catalog-refresh")
            raise

    def _response(self, snapshot: dict[str, Any]) -> dict[str, Any]:
        stale = self._is_stale(snapshot)
        with self._lock:
            loading = self._loading
        catalog = copy.deepcopy(snapshot.get("catalog"))
        return {
            "catalog": catalog if catalog is not None else {},
            "catalog_meta": {
                "ready": catalog is not None,
                "stale": stale,
                "loading": loading,
                "pending": stale,
                "fetched_at": snapshot.get("fetched_at"),
                "expires_at": snapshot.get("expires_at"),
                "node_id": snapshot.get("node_id"),
                "last_error": snapshot.get("last_error"),
                "last_error_at": snapshot.get("last_error_at"),
            },
        }

    def _load(self) -> dict[str, Any]:
        value = self.store.get_platform_setting(MODEL_CATALOG_SNAPSHOT_KEY)
        return copy.deepcopy(value) if isinstance(value, dict) else {}

    def _save(self, snapshot: dict[str, Any], *, updated_by: str) -> None:
        self.store.set_platform_setting(
            MODEL_CATALOG_SNAPSHOT_KEY,
            snapshot,
            updated_by=updated_by,
        )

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
