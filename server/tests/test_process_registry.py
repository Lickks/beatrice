#!/usr/bin/env python3
"""Unit tests for ProcessRegistry operator-scoped tracking."""

from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.session.process_registry import ProcessRegistry  # noqa: E402


def _sleep_proc(duration: float = 5.0) -> subprocess.Popen:
    if sys.platform == "win32":
        return subprocess.Popen(["python", "-c", f"import time; time.sleep({duration})"])
    return subprocess.Popen(["sleep", str(duration)])


def test_register_carries_operator() -> None:
    reg = ProcessRegistry()
    proc = _sleep_proc()
    try:
        reg.register("turn_1", "sess_1", proc, operator_id="op_alice", unix_user="awb_alice")
        alive = reg.list_alive()
        assert len(alive) == 1
        assert alive[0]["operator_id"] == "op_alice"
        assert alive[0]["unix_user"] == "awb_alice"
        assert alive[0]["pid"] == proc.pid
    finally:
        proc.kill()
        try:
            proc.wait(timeout=3)
        except Exception:
            pass


def test_kill_operator_only_targets_that_operator() -> None:
    reg = ProcessRegistry()
    p1 = _sleep_proc()
    p2 = _sleep_proc()
    try:
        reg.register("turn_1", "sess_1", p1, operator_id="op_alice", unix_user="awb_alice")
        reg.register("turn_2", "sess_2", p2, operator_id="op_bob", unix_user="awb_bob")
        killed = reg.kill_operator("op_alice")
        assert killed == 1
        # bob's process should still be tracked and alive
        alive = reg.list_alive()
        assert len(alive) == 1
        assert alive[0]["operator_id"] == "op_bob"
    finally:
        p1.kill()
        p2.kill()
        try:
            p1.wait(timeout=3)
            p2.wait(timeout=3)
        except Exception:
            pass


def main() -> int:
    test_register_carries_operator()
    test_kill_operator_only_targets_that_operator()
    print("PROCESS_REGISTRY_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
