"""Unit tests for the physical operator deletion flow (delete_operator)."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from awb_server.admin.admin_service import AdminService
from awb_server.core.isolation import remove_unix_user
from awb_server.core.store import Operator


def _op(root: Path, *, unix_user: str | None = None) -> Operator:
    return Operator(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root=str(root),
        created_at="2026-01-01T00:00:00+08:00",
        unix_user=unix_user,
        unix_uid=30001 if unix_user else None,
        unix_gid=30001 if unix_user else None,
    )


def _admin(store: MagicMock) -> AdminService:
    return AdminService(store)


def test_remove_unix_user_non_posix_or_missing_is_false(tmp_path: Path) -> None:
    # 非 POSIX 直接 False；POSIX 上不存在的用户也 False（no-op 安全）。
    assert remove_unix_user("definitely-not-a-real-user-awb") is False


def test_admin_delete_operator_removes_tree_and_calls_store(tmp_path: Path) -> None:
    root = tmp_path / "personal"
    root.mkdir()
    (root / "workspaces").mkdir()
    (root / "home").mkdir()
    op = _op(root, unix_user=None)
    store = MagicMock()
    store.get_operator_by_name.return_value = op
    store.get_operator.return_value = op
    store.delete_operator.return_value = op

    res = _admin(store).delete_operator("alice")

    assert res["ok"] is True
    assert res["name"] == "alice"
    assert res["removed_personal_root"] is True
    assert res["userdel_ok"] is False  # unix_user=None → 不删系统用户
    assert not root.exists()
    store.delete_operator.assert_called_once_with(op.id)


def test_admin_delete_operator_not_found(tmp_path: Path) -> None:
    store = MagicMock()
    store.get_operator_by_name.return_value = None
    store.get_operator.return_value = None
    res = _admin(store).delete_operator("ghost")
    assert res == {"ok": False, "code": "not_found", "error": "operator not found"}
    store.delete_operator.assert_not_called()


def test_admin_delete_operator_runs_userdel_when_bound(tmp_path: Path) -> None:
    root = tmp_path / "personal"
    root.mkdir()
    op = _op(root, unix_user="awb_alice")
    store = MagicMock()
    store.get_operator_by_name.return_value = op
    store.get_operator.return_value = op
    store.delete_operator.return_value = op

    with patch("awb_server.core.isolation.remove_unix_user", return_value=True) as m:
        res = _admin(store).delete_operator("alice")

    m.assert_called_once_with("awb_alice")
    assert res["userdel_ok"] is True
    assert res["userdel_error"] is None
    assert not root.exists()


def test_admin_delete_operator_reports_userdel_failure(tmp_path: Path) -> None:
    root = tmp_path / "personal"
    root.mkdir()
    op = _op(root, unix_user="awb_alice")
    store = MagicMock()
    store.get_operator_by_name.return_value = op
    store.get_operator.return_value = op
    store.delete_operator.return_value = op

    with patch("awb_server.core.isolation.remove_unix_user", return_value=False):
        res = _admin(store).delete_operator("alice")

    # userdel 失败只告警，不影响整体删除结果。
    assert res["ok"] is True
    assert res["userdel_ok"] is False
    assert "userdel" in (res["userdel_error"] or "")
    assert res["removed_personal_root"] is True


def test_admin_delete_operator_tree_missing_is_ok(tmp_path: Path) -> None:
    root = tmp_path / "never-created"
    op = _op(root, unix_user=None)
    store = MagicMock()
    store.get_operator_by_name.return_value = op
    store.get_operator.return_value = op
    store.delete_operator.return_value = op

    res = _admin(store).delete_operator("alice")

    assert res["ok"] is True
    assert res["removed_personal_root"] is False  # 目录不存在 → 无需删
    assert res["personal_root_error"] is None
