"""Per-operator personal workspace disk quota.

The sandbox is ``data/operators/<name>/`` (``personal_root`` = home + workspaces
+ state). Quota enforcement is layered:

- L1: RPC / multipart-upload write paths check ``ensure_can_write`` before
  writing (covers desktop file browser / import / upload);
- L2: ``isolation.spawn_as_operator`` refuses to start agent/cc-mgr processes
  once the workspace is over quota (no new turns);
- L3: bwrap mounts ``personal_root`` read-only for interactive /term when over
  quota, so in-sandbox writes fail with EROFS while the user can still clean up.

Usage is computed with ``os.walk`` (cross-platform, no FS-quota dependency) and
cached briefly so spawn/write checks do not re-walk huge trees on every call.
"""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from awb_common.store.types import Operator

from awb_common.admin import platform_settings as platset

# personal_root -> (checked_at_monotonic, bytes)
_usage_cache: dict[str, tuple[float, int]] = {}
_cache_lock = threading.RLock()
# 用量缓存有效期：server 侧写盘后立即 invalidate，其余靠 60s 过期兜底。
CACHE_MAX_AGE_SEC = 60.0


class QuotaError(Exception):
    """Workspace over quota; carries a stable machine code."""

    def __init__(self, message: str, code: str = "workspace_quota_exceeded") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


def usage_bytes(root: str | Path) -> int:
    """Total bytes under ``root`` (no symlink follow; best-effort per entry)."""
    root = Path(root)
    if not root.is_dir():
        return 0
    total = 0
    for dirpath, _dirnames, filenames in os.walk(root, followlinks=False):
        for name in filenames:
            try:
                total += os.lstat(os.path.join(dirpath, name)).st_size
            except OSError:
                continue
    return total


def cached_usage(root: str | Path, *, max_age: float = CACHE_MAX_AGE_SEC) -> int:
    key = str(Path(root).resolve())
    now = time.monotonic()
    with _cache_lock:
        hit = _usage_cache.get(key)
        if hit is not None and now - hit[0] <= max_age:
            return hit[1]
    used = usage_bytes(key)
    with _cache_lock:
        _usage_cache[key] = (time.monotonic(), used)
    return used


def invalidate(root: str | Path) -> None:
    """Drop the cached usage after a server-side write/delete frees or adds bytes."""
    key = str(Path(root).resolve())
    with _cache_lock:
        _usage_cache.pop(key, None)


def resolved_limit(op: "Operator", settings: Any) -> int | None:
    """Effective quota limit in bytes, or None when unlimited.

    Per-operator override (``operators.workspace_quota_bytes``) wins:
    0 = unlimited, >0 = custom. Otherwise fall back to the global platform
    setting, then the bootstrap Settings/env. A global/bootstrap value of 0
    is also unlimited — same meaning as the admin UI copy.
    """
    raw = getattr(op, "workspace_quota_bytes", None)
    if raw is not None:
        try:
            n = int(raw)
        except (TypeError, ValueError):
            n = 0
        if n == 0:
            return None
        if n > 0:
            return n
    if platset.workspace_quota_enabled():
        return _positive_limit(platset.workspace_quota_bytes())
    if getattr(settings, "workspace_quota_enabled", False):
        return _positive_limit(getattr(settings, "workspace_quota_bytes", None))
    return None


def _positive_limit(raw: Any) -> int | None:
    try:
        n = int(raw)
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def quota_status(op: "Operator", settings: Any, *, refresh: bool = False) -> dict[str, Any]:
    """Admin-facing snapshot: limit / used / percent for the operator sandbox."""
    limit = resolved_limit(op, settings)
    used = usage_bytes(op.personal_root) if refresh else cached_usage(op.personal_root)
    return {
        "workspace_quota_enabled": limit is not None,
        "workspace_quota_limit": limit,
        "workspace_usage_bytes": used,
        "workspace_quota_used_percent": round(used * 100.0 / limit, 1) if limit else None,
    }


def ensure_can_write(op: "Operator", settings: Any, delta: int = 0) -> None:
    """Raise QuotaError when ``used + delta`` exceeds the limit; no-op when unlimited."""
    limit = resolved_limit(op, settings)
    if limit is None or limit <= 0:
        return
    if cached_usage(op.personal_root) + max(0, int(delta)) > limit:
        raise QuotaError(
            "个人工作区空间已满（配额用尽），请清理文件或联系管理员扩容",
            "workspace_quota_exceeded",
        )


def over_quota(op: "Operator", settings: Any) -> bool:
    """True when the sandbox is already over its limit (no-op when unlimited)."""
    limit = resolved_limit(op, settings)
    if limit is None or limit <= 0:
        return False
    return cached_usage(op.personal_root) > limit
