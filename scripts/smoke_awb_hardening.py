#!/usr/bin/env python3
"""Phase 5 smoke: rate limit, audit log, instant revoke, process registry.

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

from awb_server.audit import AuditLog
from awb_server.config import Settings
from awb_server.main import create_app
from awb_server.process_registry import ProcessRegistry
from awb_server.rate_limit import RateLimiter
from awb_server.store import Store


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
        settings = Settings(
            host="127.0.0.1",
            port=0,
            data_dir=tmp,
            admin_token="admin-hard-token",
            rate_limit_max=5,
            rate_limit_window_sec=60.0,
        )
        app = create_app(settings)
        store: Store = app.state.store
        store.create_operator("alice", "Alice")
        _, tok = store.issue_token("alice", "hard")

        with TestClient(app) as client:
            # audit + normal rpc
            for _ in range(3):
                r = client.post(
                    "/rpc",
                    headers={"Authorization": f"Bearer {tok}"},
                    json={"method": "whoami", "params": {}},
                )
                assert r.status_code == 200, r.text

            audit_path = settings.audit_path
            assert audit_path.is_file(), "audit.jsonl missing"
            lines = [json.loads(x) for x in audit_path.read_text(encoding="utf-8").splitlines() if x.strip()]
            assert any(x.get("method") == "whoami" and x.get("ok") is True for x in lines)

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

            # instant revoke
            store.revoke_token_by_hash(tok)
            r = client.post(
                "/rpc",
                headers={"Authorization": f"Bearer {tok}"},
                json={"method": "whoami", "params": {}},
            )
            # may be 401 or 429 if still limited — both prove revoke or limiter; force new key via admin
            if r.status_code != 401:
                # create fresh app limiter by new token then revoke
                _, tok2 = store.issue_token("alice", "hard2")
                store.revoke_token_by_hash(tok2)
                r2 = client.post(
                    "/rpc",
                    headers={"Authorization": f"Bearer {tok2}"},
                    json={"method": "whoami", "params": {}},
                )
                assert r2.status_code == 401, r2.text
            else:
                assert r.status_code == 401

            # admin process list
            r = client.get(
                "/admin/processes",
                headers={"Authorization": "Bearer admin-hard-token"},
            )
            assert r.status_code == 200, r.text
            assert "processes" in r.json()

        # audit helper direct
        al = AuditLog(tmp / "a2.jsonl")
        al.write("test", actor="t", ok=True)
        assert (tmp / "a2.jsonl").is_file()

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
