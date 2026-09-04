#!/usr/bin/env python3
"""Control Plane admin API smoke: create node/user, login, reset, disable.

Prints SMOKE_ADMIN_API_OK
"""

from __future__ import annotations

import shutil
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

_SERVER = Path(__file__).resolve().parents[2] / "server"
for _p in (_SERVER / "shared", _SERVER / "control-plane", _SERVER / "execution-node", _SERVER / "tests"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

from awb_cp.control_store import InMemoryControlStore
from awb_cp.app import create_control_plane_app
from awb_common.config import Settings


def _rpc(client, token: str, method: str, params: dict | None = None):
    return client.post(
        "/rpc",
        headers={"Authorization": f"Bearer {token}"},
        json={"method": method, "params": params or {}},
    )


def main() -> int:
    try:
        from fastapi.testclient import TestClient
    except ImportError:
        print("fastapi required", file=sys.stderr)
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="awb-admin-"))
    store = InMemoryControlStore()
    try:
        settings = Settings(
            role="control-plane",
            data_dir=tmp,
            admin_token="admin-api-token",
            control_signing_key_path=tmp / "signing.key",
        )
        admin = "admin-api-token"
        with patch("awb_cp.control_store.ControlStore", return_value=store), TestClient(
            create_control_plane_app(settings)
        ) as client:
            node = _rpc(
                client,
                admin,
                "admin_node_create",
                {"name": "node-a", "public_url": "https://node-a.example"},
            )
            assert node.status_code == 200, node.text
            node_id = node.json()["result"]["node"]["id"]

            created = _rpc(
                client,
                admin,
                "admin_operator_create",
                {"username": "alice", "display_name": "Alice", "node_id": node_id},
            )
            assert created.status_code == 200, created.text
            body = created.json()["result"]
            assert body["operator"]["username"] == "alice"
            initial_password = body["initial_password"]
            assert initial_password and len(initial_password) >= 12, created.text
            assert "node_projection_pending" in (body.get("warnings") or [])

            listed = _rpc(client, admin, "admin_operator_list", {})
            assert listed.status_code == 200, listed.text
            operators = listed.json()["result"]["operators"]
            assert any(row["username"] == "alice" for row in operators)

            settings_get = _rpc(client, admin, "admin_platform_settings_get", {})
            assert settings_get.status_code == 200, settings_get.text
            plat = settings_get.json()["result"]
            assert plat.get("public_base_url") is not None or "public_base_url" in plat or plat.get("runtime")

            login = client.post("/auth/login", json={"username": "alice", "password": initial_password})
            assert login.status_code == 200, login.text
            login_body = login.json()["result"]
            assert login_body["user"]["username"] == "alice"
            control_token = login_body["control_token"]
            assert control_token

            denied = _rpc(client, control_token, "admin_operator_list", {})
            assert denied.status_code in {401, 403}, denied.text

            logout = client.post("/auth/logout", headers={"Authorization": f"Bearer {control_token}"})
            assert logout.status_code == 200, logout.text

            wrong = client.post("/auth/login", json={"username": "alice", "password": "wrong"})
            assert wrong.status_code == 400, wrong.text
            assert wrong.json()["code"] == "login_failed"

            reset = _rpc(client, admin, "admin_operator_reset_password", {"name": "alice"})
            assert reset.status_code == 200, reset.text
            new_password = reset.json()["result"]["password"]
            assert new_password and new_password != initial_password

            login2 = client.post("/auth/login", json={"username": "alice", "password": new_password})
            assert login2.status_code == 200, login2.text
            control_token2 = login2.json()["result"]["control_token"]

            disabled = _rpc(
                client,
                admin,
                "admin_operator_set_active",
                {"name": "alice", "active": False},
            )
            assert disabled.status_code == 200, disabled.text
            stale = client.post(
                "/auth/logout",
                headers={"Authorization": f"Bearer {control_token2}"},
            )
            assert stale.status_code in {200, 401}, stale.text

            enabled = _rpc(
                client,
                admin,
                "admin_operator_set_active",
                {"name": "alice", "active": True},
            )
            assert enabled.status_code == 200, enabled.text
            login3 = client.post("/auth/login", json={"username": "alice", "password": new_password})
            assert login3.status_code == 200, login3.text

            usage = _rpc(client, admin, "admin_usage_overview", {"days": 7})
            assert usage.status_code == 200, usage.text
            overview = usage.json()["result"]
            assert "totals" in overview or "operators" in overview or "daily" in overview

        print("SMOKE_ADMIN_API_OK")
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
