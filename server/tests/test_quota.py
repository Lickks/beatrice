"""Unit tests for the per-operator workspace disk quota (quota.py)."""

from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import patch

import pytest

from awb_server.quota import disk as quota_mod
from awb_server.core.config import Settings
from awb_server.core.store import Operator

_ENV_KEYS = ("AWB_WORKSPACE_QUOTA_ENABLED", "AWB_WORKSPACE_QUOTA_BYTES")


@pytest.fixture(autouse=True)
def _clean_quota_state():
    """Reset the module usage cache + quota env so tests are hermetic."""
    env_bak = {k: os.environ.get(k) for k in _ENV_KEYS}
    for k in _ENV_KEYS:
        os.environ.pop(k, None)
    quota_mod._usage_cache.clear()
    yield
    quota_mod._usage_cache.clear()
    for k, v in env_bak.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v


def _op(root: Path, *, quota: int | None = None) -> Operator:
    return Operator(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root=str(root),
        created_at="2026-01-01T00:00:00+08:00",
        workspace_quota_bytes=quota,
    )


def test_usage_bytes_counts_files_and_skips_symlink_targets(tmp_path: Path) -> None:
    (tmp_path / "a.txt").write_bytes(b"hello")
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "b.bin").write_bytes(b"x" * 100)
    # 符号链接不跟进：链接自身计入 st_size，目标文件不算。
    try:
        os.symlink(tmp_path / "sub" / "b.bin", tmp_path / "link.bin")
        expect = 5 + 100 + len(os.readlink(tmp_path / "link.bin"))
    except OSError:
        expect = 5 + 100
    assert quota_mod.usage_bytes(tmp_path) == expect
    assert quota_mod.usage_bytes(tmp_path / "missing") == 0


def test_resolved_limit_default_unlimited(tmp_path: Path) -> None:
    assert quota_mod.resolved_limit(_op(tmp_path, quota=None), Settings()) is None


def test_resolved_limit_zero_means_unlimited(tmp_path: Path) -> None:
    assert quota_mod.resolved_limit(_op(tmp_path, quota=0), Settings()) is None


def test_resolved_limit_override_wins(tmp_path: Path) -> None:
    assert quota_mod.resolved_limit(_op(tmp_path, quota=1024), Settings()) == 1024


def test_resolved_limit_global_when_enabled(tmp_path: Path) -> None:
    op = _op(tmp_path, quota=None)
    with (
        patch.object(quota_mod.platset, "workspace_quota_enabled", return_value=True),
        patch.object(quota_mod.platset, "workspace_quota_bytes", return_value=2048),
    ):
        assert quota_mod.resolved_limit(op, Settings()) == 2048


def test_resolved_limit_global_zero_means_unlimited(tmp_path: Path) -> None:
    op = _op(tmp_path, quota=None)
    with (
        patch.object(quota_mod.platset, "workspace_quota_enabled", return_value=True),
        patch.object(quota_mod.platset, "workspace_quota_bytes", return_value=0),
    ):
        assert quota_mod.resolved_limit(op, Settings()) is None
        assert quota_mod.over_quota(op, Settings()) is False


def test_resolved_limit_settings_bootstrap(tmp_path: Path) -> None:
    op = _op(tmp_path, quota=None)
    settings = Settings(workspace_quota_enabled=True, workspace_quota_bytes=4096)
    assert quota_mod.resolved_limit(op, settings) == 4096


def test_ensure_can_write_under_and_over(tmp_path: Path) -> None:
    (tmp_path / "f").write_bytes(b"z" * 100)
    op = _op(tmp_path, quota=1000)
    # used=100，delta=899 → 999 未超
    quota_mod.ensure_can_write(op, Settings(), delta=899)
    with pytest.raises(quota_mod.QuotaError) as cm:
        quota_mod.ensure_can_write(op, Settings(), delta=901)
    assert cm.value.code == "workspace_quota_exceeded"


def test_ensure_can_write_unlimited_noop(tmp_path: Path) -> None:
    (tmp_path / "f").write_bytes(b"z" * 10_000_000)
    op = _op(tmp_path, quota=None)
    quota_mod.ensure_can_write(op, Settings(), delta=10_000_000)  # 不抛


def test_over_quota(tmp_path: Path) -> None:
    (tmp_path / "f").write_bytes(b"z" * 500)
    assert quota_mod.over_quota(_op(tmp_path, quota=400), Settings()) is True
    assert quota_mod.over_quota(_op(tmp_path, quota=None), Settings()) is False
    assert quota_mod.over_quota(_op(tmp_path, quota=0), Settings()) is False


def test_quota_status_shape(tmp_path: Path) -> None:
    (tmp_path / "f").write_bytes(b"z" * 250)
    st = quota_mod.quota_status(_op(tmp_path, quota=1000), Settings())
    assert st["workspace_quota_enabled"] is True
    assert st["workspace_quota_limit"] == 1000
    assert st["workspace_usage_bytes"] == 250
    assert st["workspace_quota_used_percent"] == 25.0


def test_cache_invalidate(tmp_path: Path) -> None:
    (tmp_path / "f").write_bytes(b"a" * 10)
    op = _op(tmp_path, quota=None)
    assert quota_mod.cached_usage(op.personal_root) == 10
    (tmp_path / "g").write_bytes(b"b" * 90)
    # 缓存未过期：仍返回旧值
    assert quota_mod.cached_usage(op.personal_root) == 10
    quota_mod.invalidate(op.personal_root)
    assert quota_mod.cached_usage(op.personal_root) == 100
