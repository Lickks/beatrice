#!/usr/bin/env python3
"""Phase 5 smoke: rate limit and process registry.

Prints SMOKE_AWB_HARDENING_OK
"""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1] / "server"
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.admin_service import AdminService
from awb_server.main import create_app
from awb_server.process_registry import ProcessRegistry
from awb_server.rate_limit import RateLimiter
from awb_server.test_mysql_util import settings_for_test


def main() -> int:
    import os

    os.environ["AWB_ENGINE"] = "demo"
    try:
        from fastapi.testclient import TestClient
    except ImportError:
        print("fastapi required", file=sys.stderr)
        return 2

    # --- unit: rate limiter ---
    lim = RateLimiter(max_calls=3, window_sec=60.0)
    assert lim.allow("k")
    assert lim.allow("k")
    assert lim.allow("k")
    assert not lim.allow("k")
    assert lim.remaining("k") == 0

    # --- unit: process registry reap ---
    class FakeProc:
        def __init__(self, pid: int, alive: bool = True) -> None:
            self.pid = pid
            self._alive = alive
            self.killed = False

        def poll(self):
            return None if self._alive else 0

        def kill(self):
            self.killed = True
            self._alive = False

        def wait(self, timeout=None):
            return 0

    reg = ProcessRegistry()
    fp = FakeProc(4242)
    reg.register("turn_x", "sess_x", fp)  # type: ignore[arg-type]
    reaped = reg.reap_orphans(max_age_sec=0)
    assert len(reaped) == 1 and reaped[0]["pid"] == 4242
    assert fp.killed

    tmp = Path(tempfile.mkdtemp(prefix="awb-hard-"))
    try:
        settings = settings_for_test(tmp, admin_token="admin-hard-token")
        settings.rate_limit_enabled = True
        settings.rate_limit_max = 5
        settings.rate_limit_window_sec = 60.0
        app = create_app(settings)
        admin = AdminService(app.state.store, settings=settings)
        password = admin.create_operator("alice", "Alice")["initial_password"]

        with TestClient(app) as client:
            login = client.post("/auth/login", json={"operator": "alice", "password": password})
            assert login.status_code == 200, login.text
            tok = login.json()["access_token"]
            # normal rpc
            for _ in range(3):
                r = client.post(
                    "/rpc",
                    headers={"Authorization": f"Bearer {tok}"},
                    json={"method": "whoami", "params": {}},
                )
                assert r.status_code == 200, r.text

            # rate limit
            hit_429 = False
            for _ in range(20):
                r = client.post(
                    "/rpc",
                    headers={"Authorization": f"Bearer {tok}"},
                    json={"method": "whoami", "params": {}},
                )
                if r.status_code == 429:
                    hit_429 = True
                    body = r.json()
                    assert body.get("code") == "rate_limited"
                    break
            assert hit_429, "expected 429 rate_limited"

            # Logout invalidates an authenticated session.
            logout = client.post(
                "/auth/logout",
                headers={"Authorization": f"Bearer {tok}"},
            )
            assert logout.status_code == 200, logout.text
            r = client.post(
                "/rpc",
                headers={"Authorization": f"Bearer {tok}"},
                json={"method": "whoami", "params": {}},
            )
            assert r.status_code in (401, 429), r.text

            # admin process list
            r = client.get(
                "/admin/processes",
                headers={"Authorization": "Bearer admin-hard-token"},
            )
            assert r.status_code == 200, r.text
            assert "processes" in r.json()

        print("SMOKE_AWB_HARDENING_OK")
        return 0
    except Exception as e:
        print(f"SMOKE_AWB_HARDENING_FAIL: {e}", file=sys.stderr)
        import traceback

        traceback.print_exc()
        return 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
