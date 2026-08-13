#!/usr/bin/env python3
"""Phase 2 smoke: turn_start (demo engine) writes file; fs_read sees it. Prints SMOKE_TURN_OK."""

from __future__ import annotations

import shutil
import sys
import tempfile
import time
from pathlib import Path

_SERVER = Path(__file__).resolve().parent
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


def main() -> int:
    import os

    os.environ["AWB_ENGINE"] = "demo"
    try:
        from fastapi.testclient import TestClient
    except ImportError:
        print("fastapi required", file=sys.stderr)
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="awb-turn-"))
    try:
        settings = Settings(
            host="127.0.0.1",
            port=0,
            data_dir=tmp,
            admin_token="admin-smoke-token",
        )
        app = create_app(settings)
        store: Store = app.state.store
        store.create_operator("alice", "Alice")
        store.create_operator("bob", "Bob")
        _, alice_tok = store.issue_token("alice", "smoke")
        _, bob_tok = store.issue_token("bob", "smoke")

        with TestClient(app) as client:
            r = _rpc(client, alice_tok, "workspace_create", {"name": "proj"})
            assert r.status_code == 200, r.text
            r = _rpc(
                client,
                alice_tok,
                "session_create",
                {"workspace": "proj", "title": "smoke"},
            )
            assert r.status_code == 200, r.text
            sess = r.json()["result"]
            sid = sess["id"]

            msg = (
                "WRITE hello.txt <<<\n"
                "hello-from-turn\n"
                ">>>"
            )
            r = _rpc(
                client,
                alice_tok,
                "turn_start",
                {"session_id": sid, "message": msg},
            )
            assert r.status_code == 200, r.text
            turn_id = r.json()["result"]["turn_id"]

            # poll turn_get until done
            deadline = time.time() + 10
            status = "running"
            while time.time() < deadline:
                r = _rpc(client, alice_tok, "turn_get", {"turn_id": turn_id})
                assert r.status_code == 200, r.text
                status = r.json()["result"]["status"]
                if status in ("done", "error", "interrupted"):
                    break
                time.sleep(0.05)
            assert status == "done", f"turn status={status} body={r.text}"

            # fs_read sees file
            r = _rpc(
                client,
                alice_tok,
                "fs_read",
                {"workspace": "proj", "path": "hello.txt"},
            )
            assert r.status_code == 200, r.text
            assert r.json()["result"]["content"].strip() == "hello-from-turn"

            # resume id set; second turn appends note
            r = _rpc(client, alice_tok, "session_get", {"session_id": sid})
            assert r.status_code == 200, r.text
            assert r.json()["result"].get("resume_id"), r.text

            r = _rpc(
                client,
                alice_tok,
                "turn_start",
                {"session_id": sid, "message": "just chatting"},
            )
            assert r.status_code == 200, r.text
            turn2 = r.json()["result"]["turn_id"]
            deadline = time.time() + 10
            while time.time() < deadline:
                r = _rpc(client, alice_tok, "turn_get", {"turn_id": turn2})
                if r.json()["result"]["status"] == "done":
                    break
                time.sleep(0.05)
            r = _rpc(
                client,
                alice_tok,
                "fs_read",
                {"workspace": "proj", "path": "awb_turn_notes.md"},
            )
            assert r.status_code == 200, r.text
            assert "just chatting" in r.json()["result"]["content"]

            # bob isolation: no alice session
            r = _rpc(client, bob_tok, "session_get", {"session_id": sid})
            assert r.status_code == 404 or "error" in r.json(), r.text

            # approval mini-loop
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
                    "message": "APPROVE tool=Bash detail=echo danger\nWRITE ok.txt <<<\nok\n>>>",
                },
            )
            turn3 = r.json()["result"]["turn_id"]
            # wait for approval event via bus history / poll store
            appr_id = None
            deadline = time.time() + 5
            while time.time() < deadline and not appr_id:
                # peek sqlite via store private
                import sqlite3

                conn = sqlite3.connect(settings.sqlite_path)
                conn.row_factory = sqlite3.Row
                row = conn.execute(
                    "SELECT id FROM approvals WHERE turn_id = ? AND status = 'pending'",
                    (turn3,),
                ).fetchone()
                conn.close()
                if row:
                    appr_id = row["id"]
                    break
                time.sleep(0.05)
            assert appr_id, "approval not created"
            r = _rpc(
                client,
                alice_tok,
                "approval_resolve",
                {"approval_id": appr_id, "decision": "approve"},
            )
            assert r.status_code == 200, r.text
            deadline = time.time() + 10
            while time.time() < deadline:
                r = _rpc(client, alice_tok, "turn_get", {"turn_id": turn3})
                if r.json()["result"]["status"] == "done":
                    break
                time.sleep(0.05)
            assert r.json()["result"]["status"] == "done", r.text
            r = _rpc(
                client,
                alice_tok,
                "fs_read",
                {"workspace": "proj", "path": "ok.txt"},
            )
            assert r.status_code == 200, r.text
            assert r.json()["result"]["content"].strip() == "ok"

        print("SMOKE_TURN_OK")
        return 0
    except Exception as e:
        print(f"SMOKE_TURN_FAIL: {e}", file=sys.stderr)
        import traceback

        traceback.print_exc()
        return 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
