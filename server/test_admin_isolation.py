#!/usr/bin/env python3
"""MySQL-backed tests for admin operator isolation provisioning + lifecycle.

Requires MySQL (same env as other store tests). Wipes tables under lock.
"""

from __future__ import annotations

import sys
import tempfile
import threading
from pathlib import Path

_SERVER = Path(__file__).resolve().parent
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.admin_service import AdminService  # noqa: E402
from awb_server.config import Settings  # noqa: E402
from awb_server.store import Store  # noqa: E402
from awb_server.test_mysql_util import mysql_from_env, settings_for_test, wait_mysql  # noqa: E402

_lock = threading.Lock()


def _service(tmp: Path, *, isolation_default: str = "off") -> tuple[AdminService, Store, Settings]:
    settings = settings_for_test(tmp, admin_token="admin-test-token")
    settings.isolation_default_mode = isolation_default
    settings.isolation_enabled = True
    with _lock:
        store = Store(settings.mysql_config(), tmp / "operators")
        store.wipe_all_tables()
    svc = AdminService(store, settings=settings)
    return svc, store, settings


def test_create_operator_off_default() -> None:
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        svc, store, _ = _service(tmp, isolation_default="off")
        res = svc.create_operator("alice", "Alice")
        assert res["isolation_mode"] == "off"
        op = store.get_operator_by_name("alice")
        assert op is not None and op.isolation_mode == "off"


def test_create_operator_os_user_mode() -> None:
    import os
    from unittest import mock

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        svc, store, settings = _service(tmp, isolation_default="os_user")
        home = tmp / "operators" / "alice" / "home"
        if os.name != "posix":
            res = svc.create_operator(
                "alice",
                "Alice",
                create_unix_user=True,
                unix_uid=30001,
                unix_gid=30001,
                home_dir=str(home),
            )
            # Non-POSIX dev host: OS isolation is force-degraded to off; never
            # pretend a Windows box has per-operator Linux users.
            assert res["isolation_mode"] == "off"
            assert res["unix_user"] is None
            return
        # Mock useradd + tree so unit tests don't need real root useradd.
        with (
            mock.patch(
                "awb_server.admin_service.ensure_unix_user",
                return_value=("awb_alice", 30001, 30001),
            ),
            mock.patch("awb_server.admin_service.repair_os_tree", return_value=None),
            mock.patch(
                "awb_server.admin_service.doctor_operator",
                return_value={"ok": True, "mode": "os_user"},
            ),
        ):
            res = svc.create_operator(
                "alice",
                "Alice",
                create_unix_user=True,
                unix_uid=30001,
                unix_gid=30001,
                home_dir=str(home),
            )
        assert res["isolation_mode"] == "os_user"
        assert res["unix_user"] == "awb_alice"
        assert res.get("provisioned") is True
        op = store.get_operator_by_name("alice")
        assert op is not None
        assert op.isolation_mode == "os_user"
        assert op.unix_user == "awb_alice"
        assert op.unix_uid == 30001
        assert op.created_unix is True
        # Default workspace + connection pack still issued.
        assert res.get("default_workspace") is not None
        assert res.get("connection_pack") is not None


def test_lifecycle_blocks_auth() -> None:
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        svc, store, _ = _service(tmp)
        svc.create_operator("alice", "Alice")
        tid, plain = store.issue_token("alice", "t")
        assert store.resolve_access_token(plain) is not None
        # suspend → token 401 + lifecycle suspended + active false + runtime stopped
        res = svc.suspend_operator("alice")
        assert res["ok"] is True
        assert "stopped" in res  # killed_turns + ccmgr_daemon keys
        assert set(res["stopped"].keys()) == {"killed_turns", "ccmgr_daemon"}
        assert store.resolve_access_token(plain) is None
        op = store.get_operator_by_name("alice")
        assert op is not None and op.lifecycle == "suspended" and op.active is False
        # resume re-enables the operator but prior tokens stay revoked (suspend
        # revokes all); a freshly issued token authenticates again.
        svc.resume_operator("alice")
        op = store.get_operator_by_name("alice")
        assert op is not None and op.lifecycle == "active" and op.active is True
        assert store.resolve_access_token(plain) is None  # old token stays revoked
        tid2, plain2 = store.issue_token("alice", "t2")
        assert store.resolve_access_token(plain2) is not None


def test_archive_blocks_auth() -> None:
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        svc, store, _ = _service(tmp)
        svc.create_operator("bob", "Bob")
        tid, plain = store.issue_token("bob", "t")
        svc.archive_operator("bob")
        assert store.resolve_access_token(plain) is None
        op = store.get_operator_by_name("bob")
        assert op is not None and op.lifecycle == "archived"


def test_doctor_off_mode() -> None:
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        svc, store, _ = _service(tmp)
        svc.create_operator("alice", "Alice")
        doc = svc.operator_doctor("alice")
        assert doc["ok"] is True
        assert doc["mode"] == "off"


def test_set_isolation_bind_unix_user() -> None:
    import os

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        svc, store, _ = _service(tmp)
        svc.create_operator("carol", "Carol")
        if os.name != "posix":
            # non-POSIX: explicit OS-user binding fails closed
            res = svc.set_operator_isolation(
                "carol", isolation_mode="os_user", unix_user="awb_carol"
            )
            assert res["ok"] is False
            assert res.get("code") == "isolation_not_posix"
            return
        # POSIX: user doesn't exist → fail with guidance
        res = svc.set_operator_isolation(
            "carol", isolation_mode="os_user", unix_user="awb_nonexistent_xyz"
        )
        assert res["ok"] is False
        assert res.get("code") == "unix_user_missing"


def test_provision_missing_unix_user_flagged() -> None:
    import os
    from unittest import mock

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        svc, store, settings = _service(tmp, isolation_default="os_user")
        if os.name != "posix":
            # Non-POSIX: create_operator force-degrades to off (never pretend a
            # Windows host is OS-isolated); nothing to provision.
            return
        # Bind a fake identity without real useradd; doctor should fail.
        with (
            mock.patch(
                "awb_server.admin_service.ensure_unix_user",
                return_value=("awb_alice", 999999, 999999),
            ),
            mock.patch("awb_server.admin_service.repair_os_tree", return_value=None),
            mock.patch(
                "awb_server.admin_service.doctor_operator",
                return_value={"ok": False, "mode": "os_user"},
            ),
        ):
            # auto_provision with doctor ok=False still returns (warning path)
            # Use create that stores fake uid then doctor fails.
            try:
                svc.create_operator(
                    "alice",
                    "Alice",
                    create_unix_user=True,
                    unix_uid=999999,
                    unix_gid=999999,
                    home_dir=str(tmp / "homes" / "alice"),
                    auto_provision=True,
                )
            except ValueError:
                # fail-closed if doctor/ensure raises — also acceptable
                pass
        # Force-store a bad binding without going through full provision.
        store.create_operator(
            "dave",
            "Dave",
            isolation_mode="os_user",
            unix_user="awb_dave_missing_xyz",
            unix_uid=999998,
            unix_gid=999998,
            home_dir=str(tmp / "homes" / "dave"),
            created_unix=True,
        )
        doc = svc.operator_doctor("dave")
        # unix user does not exist on host → doctor fails
        assert doc["ok"] is False


def test_archive_clears_unix_binding() -> None:
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        svc, store, _ = _service(tmp, isolation_default="off")
        store.create_operator(
            "smoke",
            "Smoke",
            isolation_mode="os_user_sandbox",
            unix_user="awb_smoke",
            unix_uid=30003,
            unix_gid=30003,
            created_unix=True,
        )
        assert 30003 in store.used_unix_uids()
        res = svc.archive_operator("smoke")
        assert res["ok"] is True
        assert res["unix_uid"] is None
        op = store.get_operator_by_name("smoke")
        assert op is not None
        assert op.lifecycle == "archived"
        assert op.unix_uid is None
        assert 30003 not in store.used_unix_uids()


def test_set_isolation_rejects_duplicate_uid() -> None:
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        svc, store, _ = _service(tmp, isolation_default="off")
        store.create_operator(
            "marcus",
            "Marcus",
            isolation_mode="os_user_sandbox",
            unix_user="awb_marcus",
            unix_uid=30003,
            unix_gid=30003,
            created_unix=True,
        )
        store.create_operator("smoke", "Smoke", isolation_mode="os_user_sandbox")
        res = svc.set_operator_isolation(
            "smoke",
            isolation_mode="os_user_sandbox",
            unix_user="awb_smoke",
            unix_uid=30003,
            unix_gid=30003,
        )
        assert res["ok"] is False
        assert res.get("code") == "isolation_uid_conflict"


def test_repair_duplicate_unix_uids_keeps_oldest() -> None:
    from unittest import mock

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        svc, store, _ = _service(tmp, isolation_default="off")
        store.drop_unix_uid_unique_index()
        store.create_operator(
            "smoke",
            "Smoke",
            isolation_mode="os_user_sandbox",
            unix_user="awb_smoke",
            unix_uid=30003,
            unix_gid=30003,
            created_unix=True,
        )
        store.create_operator(
            "marcus",
            "Marcus",
            isolation_mode="os_user_sandbox",
            unix_user="awb_marcus",
            unix_uid=30003,
            unix_gid=30003,
            created_unix=True,
        )
        with store._conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE operators SET created_at = %s WHERE name = %s",
                    ("2026-08-14T17:09:09+08:00", "smoke"),
                )
                cur.execute(
                    "UPDATE operators SET created_at = %s WHERE name = %s",
                    ("2026-08-15T17:18:58+08:00", "marcus"),
                )
        with (
            mock.patch(
                "awb_server.admin_service.allocate_unix_uid",
                return_value=30004,
            ),
            mock.patch(
                "awb_server.admin_service.ensure_unix_user",
                return_value=("awb_marcus", 30004, 30004),
            ),
            mock.patch("awb_server.admin_service.repair_os_tree", return_value=None),
        ):
            res = svc.repair_duplicate_unix_uids()
        assert res["ok"] is True
        assert len(res["repaired"]) == 1
        assert res["repaired"][0]["name"] == "marcus"
        assert res["repaired"][0]["to_uid"] == 30004
        smoke = store.get_operator_by_name("smoke")
        marcus = store.get_operator_by_name("marcus")
        assert smoke is not None and smoke.unix_uid == 30003
        assert marcus is not None and marcus.unix_uid == 30004
        assert store.used_unix_uids() == {30003, 30004}


def test_operator_list_carries_isolation_fields() -> None:
    from unittest import mock

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        svc, store, _ = _service(tmp, isolation_default="off")
        # isolation off: no useradd
        svc.create_operator("alice", "Alice", create_unix_user=False)
        rows = svc.list_operators()
        assert len(rows) >= 1
        alice = next(r for r in rows if r["name"] == "alice")
        assert "isolation_mode" in alice
        assert "unix_user" in alice
        assert "lifecycle" in alice
        # on non-POSIX create degrades to off; fields still present
        assert alice["isolation_mode"] in ("off", "os_user", "os_user_sandbox")


def main() -> int:
    test_create_operator_off_default()
    test_create_operator_os_user_mode()
    test_lifecycle_blocks_auth()
    test_archive_blocks_auth()
    test_doctor_off_mode()
    test_set_isolation_bind_unix_user()
    test_archive_clears_unix_binding()
    test_set_isolation_rejects_duplicate_uid()
    test_repair_duplicate_unix_uids_keeps_oldest()
    test_operator_list_carries_isolation_fields()
    test_provision_missing_unix_user_flagged()
    print("ADMIN_ISOLATION_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
