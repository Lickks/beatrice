#!/usr/bin/env python3
"""Phase 1 smoke: token isolation + fs. Exit 0 prints SMOKE_FS_OK."""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path

_SERVER = Path(__file__).resolve().parent
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.config import Settings
from awb_server.main import create_app
from awb_server.store import Store


def _rpc(client, token: str, method: str, params: dict | None = None):
    r = client.post(
        "/rpc",
        headers={"Authorization": f"Bearer {token}"},
        json={"method": method, "params": params or {}},
    )
    return r


def main() -> int:
    try:
        from fastapi.testclient import TestClient
    except ImportError:
        print("fastapi required", file=sys.stderr)
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="awb-smoke-"))
    try:
        settings = Settings(
            host="127.0.0.1",
            port=0,
            data_dir=tmp,
            admin_token="admin-smoke-token",
        )
        app = create_app(settings)
        store: Store = app.state.store

        # provision Alice / Bob
        store.create_operator("alice", "Alice")
        store.create_operator("bob", "Bob")
        _, alice_tok = store.issue_token("alice", "smoke")
        _, bob_tok = store.issue_token("bob", "smoke")

        with TestClient(app) as client:
            h = client.get("/health")
            assert h.status_code == 200 and h.json()["status"] == "ok", h.text

            # whoami
            r = _rpc(client, alice_tok, "whoami")
            assert r.status_code == 200, r.text
            body = r.json()["result"]
            assert body["name"] == "alice", body

            # create workspaces
            r = _rpc(client, alice_tok, "workspace_create", {"name": "proj"})
            assert r.status_code == 200, r.text
            r = _rpc(client, bob_tok, "workspace_create", {"name": "proj"})
            assert r.status_code == 200, r.text

            # alice writes secret
            r = _rpc(
                client,
                alice_tok,
                "fs_write",
                {"workspace": "proj", "path": "secret.txt", "content": "alice-only"},
            )
            assert r.status_code == 200, r.text
            assert r.json()["result"]["written"] is True

            # alice reads own file
            r = _rpc(
                client,
                alice_tok,
                "fs_read",
                {"workspace": "proj", "path": "secret.txt"},
            )
            assert r.status_code == 200, r.text
            assert r.json()["result"]["content"] == "alice-only"

            # bob lists own proj — must NOT see alice secret (different roots)
            r = _rpc(client, bob_tok, "fs_list", {"workspace": "proj", "path": ""})
            assert r.status_code == 200, r.text
            names = [e["name"] for e in r.json()["result"]["entries"]]
            assert "secret.txt" not in names, f"isolation broken: {names}"

            # bob cannot read alice path via same relative path in own ws
            r = _rpc(
                client,
                bob_tok,
                "fs_read",
                {"workspace": "proj", "path": "secret.txt"},
            )
            # file simply does not exist in bob's workspace
            assert r.status_code in (400, 404) or (
                r.status_code == 200 and "error" in r.json()
            ), r.text
            if r.status_code == 200 and "error" not in r.json():
                raise AssertionError("bob read alice content")
            # TestClient may return JSONResponse with error field at top level
            payload = r.json()
            if "result" in payload and payload["result"].get("content") == "alice-only":
                raise AssertionError("bob got alice secret")

            # path escape attempts
            r = _rpc(
                client,
                alice_tok,
                "fs_list",
                {"workspace": "proj", "path": "../.."},
            )
            assert "error" in r.json() or r.status_code >= 400, r.text

            r = _rpc(
                client,
                alice_tok,
                "fs_read",
                {"workspace": "proj", "path": "../../bob/workspaces/proj/x"},
            )
            assert "error" in r.json() or r.status_code >= 400, r.text

            # bob token cannot use alice workspace id if somehow guessed — workspaces are per-op name scoped
            # invalid token
            r = _rpc(client, "awb_not_a_real_token", "whoami")
            assert r.status_code == 401, r.text

            # admin whoami
            r = _rpc(client, "admin-smoke-token", "whoami")
            assert r.status_code == 200, r.text
            assert r.json()["result"]["kind"] == "admin"

            # binary upload via RPC base64
            import base64

            blob = b"\x00\x01\x02binary-ping"
            r = _rpc(
                client,
                bob_tok,
                "fs_write_bytes",
                {
                    "workspace": "proj",
                    "path": "bin/ping.bin",
                    "content_base64": base64.b64encode(blob).decode("ascii"),
                },
            )
            assert r.status_code == 200, r.text
            assert r.json()["result"]["written"] is True
            assert r.json()["result"]["size"] == len(blob)

            # multipart /fs/upload
            r = client.post(
                "/fs/upload",
                headers={"Authorization": f"Bearer {bob_tok}"},
                data={"workspace": "proj", "path": "upload/hello.txt"},
                files={"file": ("hello.txt", b"hello-upload", "text/plain")},
            )
            assert r.status_code == 200, r.text
            assert r.json()["result"]["written"] is True
            assert r.json()["result"]["size"] == len(b"hello-upload")

            r = _rpc(
                client,
                bob_tok,
                "fs_read",
                {"workspace": "proj", "path": "upload/hello.txt"},
            )
            assert r.status_code == 200, r.text
            assert r.json()["result"]["content"] == "hello-upload"

            # revoked token fails
            store.revoke_token_by_hash(alice_tok)
            r = _rpc(client, alice_tok, "whoami")
            assert r.status_code == 401, r.text

        print("SMOKE_FS_OK")
        return 0
    except Exception as e:
        print(f"SMOKE_FS_FAIL: {e}", file=sys.stderr)
        import traceback

        traceback.print_exc()
        return 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
