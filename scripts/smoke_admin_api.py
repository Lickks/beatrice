#!/usr/bin/env python3
"""Admin API smoke: create op, issue pack+claim, redeem, revoke, disable.

Prints SMOKE_ADMIN_API_OK
"""

from __future__ import annotations

import shutil
import sys
import tempfile
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1] / "server"
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.main import create_app
from awb_server.test_mysql_util import settings_for_test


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
    try:
        settings = settings_for_test(tmp, admin_token="admin-api-token")
        settings.public_base_url = "http://test.local:8788"
        app = create_app(settings)
        admin = "admin-api-token"

        with TestClient(app) as client:
            # operator token cannot call admin
            # first create via admin
            r = _rpc(
                client,
                admin,
                "admin_operator_create",
                {"name": "alice", "display_name": "Alice", "create_default_workspace": True},
            )
            assert r.status_code == 200, r.text
            body = r.json()["result"]
            assert body["name"] == "alice"
            assert body.get("default_workspace", {}).get("name") == "default"

            r = _rpc(client, admin, "admin_stats", {})
            assert r.status_code == 200, r.text
            stats = r.json()["result"]
            assert stats["operators_total"] >= 1

            r = _rpc(
                client,
                admin,
                "admin_token_issue",
                {
                    "operator": "alice",
                    "label": "smoke",
                    "with_claim": True,
                    "server_url": "http://test.local:8788",
                },
            )
            assert r.status_code == 200, r.text
            pack = r.json()["result"]
            assert pack["access_token"].startswith("awb_")
            assert pack["client_profile"]["operator"] == "alice"
            claim = pack["claim"]
            assert claim["code"]
            assert claim["url"].endswith(claim["code"])

            # operator can whoami
            op_tok = pack["access_token"]
            r = _rpc(client, op_tok, "whoami", {})
            assert r.status_code == 200, r.text
            assert r.json()["result"]["name"] == "alice"

            # operator cannot admin
            r = _rpc(client, op_tok, "admin_operator_list", {})
            assert r.status_code == 403, r.text

            # redeem claim once
            r = client.post(f"/claim/{claim['code']}/redeem")
            assert r.status_code == 200, r.text
            profile = r.json()["client_profile"]
            assert profile["access_token"] == op_tok

            # second redeem fails
            r = client.post(f"/claim/{claim['code']}/redeem")
            assert r.status_code == 404, r.text

            # workspace create by admin
            r = _rpc(
                client,
                admin,
                "admin_workspace_create",
                {"operator": "alice", "name": "extra"},
            )
            assert r.status_code == 200, r.text

            # revoke token
            r = _rpc(client, admin, "admin_token_revoke", {"token_id": pack["token_id"]})
            assert r.status_code == 200, r.text
            r = _rpc(client, op_tok, "whoami", {})
            assert r.status_code == 401, r.text

            # new token then disable operator
            r = _rpc(
                client,
                admin,
                "admin_token_issue",
                {"operator": "alice", "with_claim": False},
            )
            assert r.status_code == 200, r.text
            tok2 = r.json()["result"]["access_token"]
            r = _rpc(
                client,
                admin,
                "admin_operator_set_active",
                {"name": "alice", "active": False},
            )
            assert r.status_code == 200, r.text
            r = _rpc(client, tok2, "whoami", {})
            assert r.status_code == 401, r.text

            r = _rpc(client, admin, "admin_audit_list", {"limit": 20})
            assert r.status_code == 200, r.text
            events = r.json()["result"]["events"]
            assert any(e["action"] == "admin_operator_create" for e in events)

            # admin SPA placeholder or built
            r = client.get("/admin/")
            assert r.status_code == 200, r.text

        print("SMOKE_ADMIN_API_OK")
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
