#!/usr/bin/env python3
"""Admin API smoke: create op (initial password), login/logout, token issue/revoke, disable.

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
            # 建号即生成一次性初始密码（只显示这一次），不再签发连接包。
            initial_password = body["initial_password"]
            assert initial_password and len(initial_password) >= 12, r.text
            assert "connection_pack" not in body, r.text

            r = _rpc(client, admin, "admin_stats", {})
            assert r.status_code == 200, r.text
            stats = r.json()["result"]
            assert stats["operators_total"] >= 1

            r = _rpc(client, admin, "admin_platform_settings_get", {})
            assert r.status_code == 200, r.text
            plat = r.json()["result"]
            assert plat.get("public_base_url")
            assert "sk-" not in str(plat.get("gateway") or {})
            r = _rpc(
                client,
                admin,
                "admin_platform_settings_set",
                {
                    "public_base_url": "https://awb.smoke.local",
                    "permission_mode": "ask",
                    "isolation_default_mode": "os_user",
                    "rate_limit_enabled": False,
                },
            )
            assert r.status_code == 200, r.text
            saved = r.json()["result"]
            assert saved["public_base_url"] == "https://awb.smoke.local"
            assert saved["runtime"]["permission_mode"] == "ask"
            assert "sk-" not in str(saved.get("gateway") or {})
            r = _rpc(client, admin, "admin_public_base_url", {})
            assert r.json()["result"]["public_base_url"] == "https://awb.smoke.local"

            r = _rpc(
                client,
                admin,
                "admin_token_issue",
                {
                    "operator": "alice",
                    "label": "smoke",
                    "server_url": "http://test.local:8788",
                },
            )
            assert r.status_code == 200, r.text
            pack = r.json()["result"]
            assert pack["access_token"].startswith("awb_")
            assert pack["client_profile"]["operator"] == "alice"

            # operator can whoami
            op_tok = pack["access_token"]
            r = _rpc(client, op_tok, "whoami", {})
            assert r.status_code == 200, r.text
            assert r.json()["result"]["name"] == "alice"

            # operator cannot admin
            r = _rpc(client, op_tok, "admin_operator_list", {})
            assert r.status_code == 403, r.text

            # account login (product path): login -> whoami -> logout -> 401
            r = client.post("/auth/login", json={"operator": "alice", "password": initial_password})
            assert r.status_code == 200, r.text
            login_tok = r.json()["access_token"]
            assert login_tok.startswith("awb_")
            r = _rpc(client, login_tok, "whoami", {})
            assert r.status_code == 200, r.text
            r = client.post("/auth/logout", headers={"Authorization": f"Bearer {login_tok}"})
            assert r.status_code == 200, r.text
            r = _rpc(client, login_tok, "whoami", {})
            assert r.status_code == 401, r.text

            # wrong password rejected
            r = client.post("/auth/login", json={"operator": "alice", "password": "wrong"})
            assert r.status_code == 401, r.text

            # reset password: new password returned once + all old tokens revoked
            r = _rpc(client, admin, "admin_operator_reset_password", {"name": "alice"})
            assert r.status_code == 200, r.text
            new_password = r.json()["result"]["password"]
            assert new_password and new_password != initial_password
            # old issued token now revoked
            r = _rpc(client, op_tok, "whoami", {})
            assert r.status_code == 401, r.text
            # login with the new password works
            r = client.post("/auth/login", json={"operator": "alice", "password": new_password})
            assert r.status_code == 200, r.text
            login_tok2 = r.json()["access_token"]
            r = _rpc(client, login_tok2, "whoami", {})
            assert r.status_code == 200, r.text

            # workspace create by admin
            r = _rpc(
                client,
                admin,
                "admin_workspace_create",
                {"operator": "alice", "name": "extra"},
            )
            assert r.status_code == 200, r.text

            # revoke an active token explicitly (pack token was already revoked by
            # the password reset above, so issue a fresh one for this check)
            r = _rpc(
                client,
                admin,
                "admin_token_issue",
                {"operator": "alice", "label": "revoke-me"},
            )
            assert r.status_code == 200, r.text
            revoke_tok = r.json()["result"]["access_token"]
            revoke_tid = r.json()["result"]["token_id"]
            r = _rpc(client, revoke_tok, "whoami", {})
            assert r.status_code == 200, r.text
            r = _rpc(client, admin, "admin_token_revoke", {"token_id": revoke_tid})
            assert r.status_code == 200, r.text
            r = _rpc(client, revoke_tok, "whoami", {})
            assert r.status_code == 401, r.text

            # new token then disable operator
            r = _rpc(
                client,
                admin,
                "admin_token_issue",
                {"operator": "alice"},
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

            # re-enable alice for rotate/usage
            r = _rpc(
                client,
                admin,
                "admin_operator_set_active",
                {"name": "alice", "active": True},
            )
            assert r.status_code == 200, r.text

            r = _rpc(client, admin, "admin_public_base_url", {})
            assert r.status_code == 200, r.text
            assert "public_base_url" in r.json()["result"]

            # rotate: revoke all + new token pack
            r = _rpc(
                client,
                admin,
                "admin_token_rotate",
                {
                    "operator": "alice",
                    "server_url": "http://test.local:8788",
                },
            )
            assert r.status_code == 200, r.text
            rot = r.json()["result"]
            assert rot["access_token"].startswith("awb_")
            assert rot["client_profile"]["server_url"] == "http://test.local:8788"
            assert "revoked_count" in rot
            # old tok2 invalid; new works
            r = _rpc(client, tok2, "whoami", {})
            assert r.status_code == 401, r.text
            r = _rpc(client, rot["access_token"], "whoami", {})
            assert r.status_code == 200, r.text

            # usage API (empty but shaped)
            r = _rpc(client, admin, "admin_operator_usage", {"operator": "alice", "days": 7})
            assert r.status_code == 200, r.text
            usage = r.json()["result"]
            assert usage["operator"] == "alice"
            assert "totals" in usage and "daily" in usage
            assert len(usage["daily"]) == 7

            # seed a fake usage row via store for aggregation check
            store = app.state.store
            op = store.get_operator_by_name("alice")
            assert op is not None
            ws = store.list_workspaces(op)[0]
            sess = store.create_session(op, ws, title="usage-smoke")
            turn = store.create_turn(op, sess["id"], "hi")
            store.finish_turn(
                turn["id"],
                status="done",
                output_text="ok",
                session_id=sess["id"],
                usage={
                    "usage": {"input_tokens": 100, "output_tokens": 20},
                    "total_cost_usd": 0.01,
                    "model": "smoke-model",
                },
            )
            r = _rpc(client, admin, "admin_operator_usage", {"operator": "alice", "days": 7})
            assert r.status_code == 200, r.text
            usage2 = r.json()["result"]
            assert usage2["totals"]["input_tokens"] >= 100
            assert usage2["totals"]["output_tokens"] >= 20
            assert usage2["totals"]["turns_with_usage"] >= 1

            # operator usage_report (cc-mgr path)
            r = _rpc(
                client,
                rot["access_token"],
                "usage_report",
                {
                    "desktop_session_id": "desktop-sess-smoke",
                    "source": "cc-mgr",
                    "model": "smoke-model",
                    "total_cost_usd": 0.02,
                    "usage": {"input_tokens": 50, "output_tokens": 10},
                },
            )
            assert r.status_code == 200, r.text
            assert r.json()["result"]["recorded"] is True
            r = _rpc(client, admin, "admin_operator_usage", {"operator": "alice", "days": 7})
            assert r.status_code == 200, r.text
            usage3 = r.json()["result"]
            assert usage3["totals"]["input_tokens"] >= 150

            # timestamps should be Asia/Shanghai (+08:00), not bare Z
            r = _rpc(client, admin, "admin_operator_list", {})
            assert r.status_code == 200, r.text
            created = r.json()["result"]["operators"][0]["created_at"]
            assert "+08:00" in created or created.endswith("+08:00"), created

            # admin SPA placeholder or built
            r = client.get("/admin/")
            assert r.status_code == 200, r.text

        print("SMOKE_ADMIN_API_OK")
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
