#!/usr/bin/env python3
"""
Alice/Bob dual-operator acceptance (no Electron UI).

Covers plan MVP isolation + approval resolve:
  1. Create Alice/Bob + tokens
  2. Alice workspace write secret; Bob cannot read it
  3. Bob cannot open Alice session
  4. Alice APPROVE flow: pending → resolve approve → WRITE lands
  5. Bob cannot approval_resolve Alice's approval id
  6. Revoked Alice token fails

Prints SMOKE_AWB_DUAL_OK
"""

from __future__ import annotations

import shutil
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1] / "server"
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.config import Settings
from awb_server.main import create_app
from awb_server.store import Store


def _rpc(client, token: str, method: str, params: dict | None = None):
    return client.post(
        "/rpc",
        headers={"Authorization": f"Bearer {token}"},
        json={"method": method, "params": params or {}},
    )


def _wait_turn(client, token: str, turn_id: str, timeout: float = 15.0) -> dict:
    deadline = time.time() + timeout
    last = {}
    while time.time() < deadline:
        r = _rpc(client, token, "turn_get", {"turn_id": turn_id})
        assert r.status_code == 200, r.text
        last = r.json()["result"]
        if last["status"] in ("done", "error", "interrupted"):
            return last
        time.sleep(0.05)
    raise AssertionError(f"turn timeout: {last}")


def main() -> int:
    import os

    os.environ["AWB_ENGINE"] = "demo"
    try:
        from fastapi.testclient import TestClient
    except ImportError:
        print("fastapi required", file=sys.stderr)
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="awb-dual-"))
    try:
        settings = Settings(
            host="127.0.0.1",
            port=0,
            data_dir=tmp,
            admin_token="admin-dual-token",
        )
        app = create_app(settings)
        store: Store = app.state.store
        store.create_operator("alice", "Alice")
        store.create_operator("bob", "Bob")
        _, alice_tok = store.issue_token("alice", "dual")
        _, bob_tok = store.issue_token("bob", "dual")

        with TestClient(app) as client:
            # --- isolation: whoami ---
            ra = _rpc(client, alice_tok, "whoami")
            rb = _rpc(client, bob_tok, "whoami")
            assert ra.json()["result"]["name"] == "alice"
            assert rb.json()["result"]["name"] == "bob"

            # --- workspaces ---
            assert _rpc(client, alice_tok, "workspace_create", {"name": "proj"}).status_code == 200
            assert _rpc(client, bob_tok, "workspace_create", {"name": "proj"}).status_code == 200

            # Alice secret
            r = _rpc(
                client,
                alice_tok,
                "fs_write",
                {"workspace": "proj", "path": "secret.txt", "content": "alice-only-secret"},
            )
            assert r.status_code == 200, r.text

            # Bob list own proj — no secret
            r = _rpc(client, bob_tok, "fs_list", {"workspace": "proj", "path": ""})
            names = [e["name"] for e in r.json()["result"]["entries"]]
            assert "secret.txt" not in names, names

            # Bob fs_read same relative path — not found / no alice content
            r = _rpc(
                client,
                bob_tok,
                "fs_read",
                {"workspace": "proj", "path": "secret.txt"},
            )
            body = r.json()
            assert "error" in body or r.status_code >= 400, body
            if "result" in body:
                assert body["result"].get("content") != "alice-only-secret"

            # Alice session
            r = _rpc(
                client,
                alice_tok,
                "session_create",
                {"workspace": "proj", "title": "alice-sess"},
            )
            assert r.status_code == 200, r.text
            alice_sid = r.json()["result"]["id"]

            # Bob cannot get Alice session
            r = _rpc(client, bob_tok, "session_get", {"session_id": alice_sid})
            assert r.status_code == 404 or "error" in r.json(), r.text

            # --- approval mini-loop (Alice) ---
            r = _rpc(
                client,
                alice_tok,
                "session_create",
                {"workspace": "proj", "title": "appr"},
            )
            sid2 = r.json()["result"]["id"]
            r = _rpc(
                client,
                alice_tok,
                "turn_start",
                {
                    "session_id": sid2,
                    "message": (
                        "APPROVE tool=Bash detail=echo danger\n"
                        "WRITE dual-ok.txt <<<\ndual-ok\n>>>"
                    ),
                },
            )
            assert r.status_code == 200, r.text
            turn_id = r.json()["result"]["turn_id"]

            appr_id = None
            deadline = time.time() + 5
            while time.time() < deadline and not appr_id:
                conn = sqlite3.connect(settings.sqlite_path)
                conn.row_factory = sqlite3.Row
                row = conn.execute(
                    "SELECT id FROM approvals WHERE turn_id = ? AND status = 'pending'",
                    (turn_id,),
                ).fetchone()
                conn.close()
                if row:
                    appr_id = row["id"]
                    break
                time.sleep(0.05)
            assert appr_id, "approval not created"

            # Bob cannot resolve Alice approval
            r = _rpc(
                client,
                bob_tok,
                "approval_resolve",
                {"approval_id": appr_id, "decision": "approve"},
            )
            assert r.status_code in (400, 403, 404) or "error" in r.json(), r.text

            # Alice approves
            r = _rpc(
                client,
                alice_tok,
                "approval_resolve",
                {"approval_id": appr_id, "decision": "approve"},
            )
            assert r.status_code == 200, r.text
            finished = _wait_turn(client, alice_tok, turn_id)
            assert finished["status"] == "done", finished

            r = _rpc(
                client,
                alice_tok,
                "fs_read",
                {"workspace": "proj", "path": "dual-ok.txt"},
            )
            assert r.status_code == 200, r.text
            assert r.json()["result"]["content"].strip() == "dual-ok"

            # Bob still cannot read alice dual-ok in bob's empty-ish proj
            r = _rpc(
                client,
                bob_tok,
                "fs_read",
                {"workspace": "proj", "path": "dual-ok.txt"},
            )
            assert "error" in r.json() or r.status_code >= 400

            # revoke Alice token
            store.revoke_token_by_hash(alice_tok)
            r = _rpc(client, alice_tok, "whoami")
            assert r.status_code == 401, r.text

        print("SMOKE_AWB_DUAL_OK")
        return 0
    except Exception as e:
        print(f"SMOKE_AWB_DUAL_FAIL: {e}", file=sys.stderr)
        import traceback

        traceback.print_exc()
        return 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
