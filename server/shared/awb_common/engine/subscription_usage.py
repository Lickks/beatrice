"""Sanitized provider subscription windows for a node operator's current account."""

from __future__ import annotations

import math
import time
from typing import Any

from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, codex_auth, engine_auth, subscription_pool


def _number(value: Any) -> float | None:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    # Avoid overflowing on malformed large integers. All wire timestamps fit in this range.
    if not 0 <= value <= 253402300799999 or not math.isfinite(value):
        return None
    return float(value)


def _window(raw: Any, percent_key: str, reset_key: str, duration: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    used = _number(raw.get(percent_key))
    if used is None or used > 100:
        return None
    seconds = _number(duration)
    resets_at = _number(raw.get(reset_key))
    return {
        "used_percent": used,
        "duration_seconds": int(seconds) if seconds and seconds <= 253402300799 else None,
        "resets_at": int(resets_at) if resets_at and resets_at <= 253402300799 else None,
    }


def read(engine: str, operator_id: str) -> dict[str, Any]:
    if engine not in (ENGINE_CLAUDE, ENGINE_CODEX):
        raise ValueError("unsupported subscription engine")
    if engine_auth.get_mode(engine) != engine_auth.MODE_SUBSCRIPTION:
        return {"status": "gateway"}

    account = subscription_pool.current(engine, operator_id)
    if engine == ENGINE_CLAUDE:
        snapshot = engine_auth.subscription_usage_snapshot(account=account)
        if not snapshot["available"]:
            reason = snapshot.get("reason")
            status = {"missing_credentials": "not_configured", "gateway": "gateway", "empty": "no_data"}.get(
                reason, "unavailable"
            )
            return {"status": status}
        raw_time = _number(snapshot.get("updatedAt"))
        collected_at = int(raw_time / 1000) if raw_time else None
        windows = [_window(snapshot.get(key), "utilization", "resetsAt", seconds)
                   for key, seconds in (("fiveHour", 5 * 3600), ("sevenDay", 7 * 86400))]
        stale = collected_at is not None and time.time() - collected_at > engine_auth.USAGE_CACHE_TTL_SEC
    else:
        # Codex may serve a cached snapshot without consulting the mounted login.
        if codex_auth.read_login(account) is None:
            return {"status": "not_configured"}
        snapshot = codex_auth.usage_snapshot(account)
        if snapshot is None:
            return {"status": "unavailable"}
        raw_time = _number(snapshot.get("collected_at"))
        collected_at = int(raw_time) if raw_time and raw_time <= 253402300799 else None
        limits = snapshot.get("rate_limit") or {}
        windows = [
            _window(row, "used_percent", "reset_at", row.get("limit_window_seconds"))
            for key in ("primary_window", "secondary_window")
            if isinstance(row := limits.get(key), dict)
        ]
        stale = snapshot.get("stale") is True or (
            collected_at is not None and time.time() - collected_at > codex_auth.USAGE_CACHE_TTL_SEC
        )

    valid = [window for window in windows if window is not None]
    now = time.time()
    current = [window for window in valid if window["resets_at"] is None or window["resets_at"] > now]
    status = "stale" if stale or len(current) < len(valid) else ("available" if current else "no_data")
    return {"status": status, "collected_at": collected_at, "windows": current}
