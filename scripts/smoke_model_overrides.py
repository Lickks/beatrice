#!/usr/bin/env python3
"""E2E: admin model overrides flow through real RPC + catalog + runtime.

Prints SMOKE_MODEL_OVERRIDES_OK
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

    tmp = Path(tempfile.mkdtemp(prefix="awb-ovr-"))
    try:
        settings = settings_for_test(tmp, admin_token="admin-ovr-token")
        app = create_app(settings)
        admin = "admin-ovr-token"

        with TestClient(app) as client:
            # -- set an override on an unknown model (gateway dir won't have it) --
            r = _rpc(
                client,
                admin,
                "admin_model_override_set",
                {
                    "model_id": "custom-ctx-model",
                    "context_window": 1_000_000,
                    "display_name": "Custom Context",
                },
            )
            assert r.status_code == 200, r.text
            body = r.json()["result"]
            assert body["model_overrides"]["custom-ctx-model"]["context_window"] == 1_000_000
            # catalog now contains the manually-added model
            ids = {m["id"]: m for m in body["catalog"]["models"]}
            assert "custom-ctx-model" in ids, list(ids)
            assert ids["custom-ctx-model"]["context_window"] == 1_000_000
            assert ids["custom-ctx-model"]["override"] is True

            # -- override a known model's window (demote 1M -> 200K) --
            r = _rpc(
                client,
                admin,
                "admin_model_override_set",
                {"model_id": "deepseek-v4-flash", "context_window": 200_000},
            )
            assert r.status_code == 200, r.text
            ids = {m["id"]: m for m in r.json()["result"]["catalog"]["models"]}
            assert ids["deepseek-v4-flash"]["context_window"] == 200_000

            # -- model_list (operator-facing) reflects overrides --
            r = _rpc(
                client,
                admin,
                "admin_operator_create",
                {"name": "alice", "display_name": "Alice"},
            )
            assert r.status_code == 200, r.text
            password = r.json()["result"]["initial_password"]
            r = client.post("/auth/login", json={"operator": "alice", "password": password})
            assert r.status_code == 200, r.text
            op_tok = r.json()["access_token"]
            r = _rpc(client, op_tok, "model_list", {})
            assert r.status_code == 200, r.text
            models = {m["id"]: m for m in r.json()["result"]["models"]}
            assert models["custom-ctx-model"]["context_window"] == 1_000_000
            assert models["deepseek-v4-flash"]["context_window"] == 200_000

            # -- agent_capabilities carries camelCase contextWindow --
            r = _rpc(client, op_tok, "agent_capabilities", {"agent": "claude-code"})
            assert r.status_code == 200, r.text
            avail = {m["id"]: m for m in r.json()["result"]["availableModels"]}
            assert avail["custom-ctx-model"]["contextWindow"] == 1_000_000
            assert avail["deepseek-v4-flash"]["contextWindow"] == 200_000

            # -- runtime [1m] suffix math follows override --
            from awb_server.runtime_claude import TurnRuntime

            rt = TurnRuntime.__new__(TurnRuntime)
            # demoted known 1M model: no suffix
            assert rt._sdk_model_string("deepseek-v4-flash") == "deepseek-v4-flash"
            # manually promoted unknown model: suffix appears
            assert rt._sdk_model_string("custom-ctx-model") == "custom-ctx-model[1m]"

            # -- delete restores known-window behavior --
            r = _rpc(client, admin, "admin_model_override_delete", {"model_id": "custom-ctx-model"})
            assert r.status_code == 200, r.text
            assert "custom-ctx-model" not in r.json()["result"]["model_overrides"]
            assert rt._sdk_model_string("custom-ctx-model") == "custom-ctx-model"

            # -- validation errors --
            r = _rpc(
                client,
                admin,
                "admin_model_override_set",
                {"model_id": "bad id", "context_window": 100},
            )
            assert r.status_code == 400, r.text
            r = _rpc(client, admin, "admin_model_override_set", {"model_id": "m1"})
            assert r.status_code == 400, r.text

            # -- operator cannot manage overrides --
            r = _rpc(client, op_tok, "admin_model_override_set", {"model_id": "x", "context_window": 1})
            assert r.status_code == 403, r.text

        print("SMOKE_MODEL_OVERRIDES_OK")
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
