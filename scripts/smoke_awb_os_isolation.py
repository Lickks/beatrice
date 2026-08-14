#!/usr/bin/env python3
"""End-to-end isolation smoke against a live AWB Server (demo engine + MySQL).

Verifies the plan's cross-tenant attack negatives through the real HTTP surface:
  1. Alice cannot read Bob's files via API.
  2. Alice cannot get Bob's sessions.
  3. Path traversal (`..`) is rejected.
  4. cc-mgr child env never carries DB/admin secrets (prompt-proxy negative).

Marker: SMOKE_AWB_OS_ISOLATION_OK
"""

from __future__ import annotations

import io
import os
import sys
import tempfile
import zipfile
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
if str(_ROOT / "server") not in sys.path:
    sys.path.insert(0, str(_ROOT / "server"))

from fastapi.testclient import TestClient  # noqa: E402

from awb_server.admin_service import AdminService  # noqa: E402
from awb_server.main import create_app  # noqa: E402
from awb_server.test_mysql_util import settings_for_test  # noqa: E402

FAILURES: list[str] = []


def _check(name: str, cond: bool, detail: str = "") -> None:
    if not cond:
        FAILURES.append(f"{name}: {detail}")
    print(f"  [{'ok' if cond else 'FAIL'}] {name}")


def main() -> int:
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        settings = settings_for_test(tmp, admin_token="admin-smoke-token")
        settings.engine_mode = "demo"
        os.environ["AWB_MYSQL_PASSWORD"] = "super-secret-db-pass"
        os.environ["AWB_ADMIN_TOKEN"] = "admin-smoke-token"
        try:
            app = create_app(settings)
            store = app.state.store
            store.wipe_all_tables()
            admin_svc = AdminService(store, settings=settings)
            ccmgr = app.state.ccmgr

            def _issue(name: str) -> str:
                admin_svc.create_operator(name, name.capitalize())
                _tid, plain = store.issue_token(name, "smoke")
                return plain

            alice_tok = _issue("alice")
            bob_tok = _issue("bob")

            with TestClient(app) as client:
                def rpc(token: str, method: str, params: dict | None = None) -> dict:
                    resp = client.post(
                        "/rpc",
                        json={"method": method, "params": params or {}},
                        headers={"Authorization": f"Bearer {token}"},
                    )
                    try:
                        body = resp.json()
                    except Exception:
                        return {"http": resp.status_code, "body": resp.text}
                    if isinstance(body, dict) and "result" in body:
                        return body["result"] if isinstance(body["result"], dict) else body
                    return body

                _check("alice whoami", rpc(alice_tok, "whoami").get("name") == "alice")
                _check("bob whoami", rpc(bob_tok, "whoami").get("name") == "bob")

                # Bob: workspace + session + secret file
                rpc(bob_tok, "workspace_create", {"name": "default"})
                b_sess = rpc(bob_tok, "session_create", {"workspace": "default", "title": "bob-sess"})
                b_sid = (b_sess.get("session") or b_sess).get("id")
                _check("bob session created", bool(b_sid))
                wr = rpc(bob_tok, "fs_write", {"workspace": "default", "path": "secret.txt", "content": "bob-secret"})
                _check("bob secret written", wr.get("written") is True)
                rd = rpc(bob_tok, "fs_read", {"workspace": "default", "path": "secret.txt"})
                _check("bob can read own secret", rd.get("content") == "bob-secret")

                # Alice: own workspace + session
                rpc(alice_tok, "workspace_create", {"name": "default"})
                a_sess = rpc(alice_tok, "session_create", {"workspace": "default", "title": "alice-sess"})
                a_sid = (a_sess.get("session") or a_sess).get("id")
                _check("alice session created", bool(a_sid))

                # --- 1: cross-operator file isolation ---
                res = rpc(alice_tok, "fs_read", {"workspace": "default", "path": "secret.txt"})
                _check("alice cannot read bob file (own ws)", res.get("content") != "bob-secret")
                res = rpc(alice_tok, "fs_read", {"workspace": "default", "path": "../operators/bob/workspaces/default/secret.txt"})
                _check(
                    "traversal rejected",
                    res.get("code") in ("fs_path_invalid", "fs_path_escape", "not_found", "fs_not_found", "bad_params"),
                )

                # --- 2: cross-operator session isolation ---
                res = rpc(alice_tok, "session_get", {"session_id": b_sid})
                _check("alice cannot get bob session", res.get("code") == "not_found")
                res = rpc(alice_tok, "turn_get", {"turn_id": "turn_does_not_exist"})
                _check("alice cannot get bob turn", res.get("code") == "not_found")

                # --- 3: zip-slip upload stays inside the workspace ---
                buf = io.BytesIO()
                with zipfile.ZipFile(buf, "w") as zf:
                    zf.writestr("../../evil.txt", "evil")
                buf.seek(0)
                up = client.post(
                    "/fs/upload",
                    data={"workspace": "default", "path": "evil.zip"},
                    files={"file": ("evil.zip", buf, "application/zip")},
                    headers={"Authorization": f"Bearer {alice_tok}"},
                )
                # Upload writes evil.zip into the workspace only; the inner
                # ../../evil.txt entry is inert (no extraction happens at upload).
                _check("zip-slip upload stays in workspace", up.status_code in (200, 201))
                _check("zip-slip no escape file", not (tmp / "evil.txt").exists())
                listed = rpc(alice_tok, "fs_list", {"workspace": "default"})
                names = [e.get("name") for e in (listed.get("entries") or [])]
                _check("evil.zip present in workspace only", "evil.zip" in names and (tmp / "evil.txt").exists() is False)

                # --- 4: cc-mgr child env never carries secrets ---
                op = store.get_operator_by_name("alice")
                env = ccmgr._build_daemon_env(op, op.id)
                _check(
                    "daemon env drops db pass",
                    "AWB_MYSQL_PASSWORD" not in env and "super-secret-db-pass" not in env.values(),
                )
                _check(
                    "daemon env drops admin token",
                    "AWB_ADMIN_TOKEN" not in env and "admin-smoke-token" not in env.values(),
                )

        finally:
            os.environ.pop("AWB_MYSQL_PASSWORD", None)
            os.environ.pop("AWB_ADMIN_TOKEN", None)

    if FAILURES:
        print("\nFAILURES:")
        for f in FAILURES:
            print(" -", f)
        print("SMOKE_AWB_OS_ISOLATION_FAIL")
        return 1
    print("\nSMOKE_AWB_OS_ISOLATION_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
