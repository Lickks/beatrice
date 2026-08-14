#!/usr/bin/env python3
"""Unit tests: real Claude resume_id only + session_compact preconditions."""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path
from unittest import mock

_SERVER = Path(__file__).resolve().parent
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.events import EventBus  # noqa: E402
from awb_server.runtime_claude import (  # noqa: E402
    TurnRuntime,
    is_real_claude_resume_id,
    normalize_claude_resume_id,
)
from awb_server.test_mysql_util import store_for_test  # noqa: E402


def _runtime(engine_mode: str = "claude") -> TurnRuntime:
    tmp = Path(tempfile.mkdtemp(prefix="awb-resume-"))
    store = store_for_test(tmp / "ops")
    return TurnRuntime(store, EventBus(), engine_mode=engine_mode)


def test_fake_resume_prefix_rejected() -> None:
    assert is_real_claude_resume_id("resume_abc123") is False
    assert normalize_claude_resume_id("resume_abc123") is None
    assert is_real_claude_resume_id("") is False
    assert is_real_claude_resume_id(None) is False
    assert is_real_claude_resume_id("  ") is False
    assert is_real_claude_resume_id("awb:sess_deadbeef") is False
    assert is_real_claude_resume_id("<pending>") is False
    assert is_real_claude_resume_id("usage:desktop-id") is False
    assert is_real_claude_resume_id("new") is False


def test_real_resume_accepted() -> None:
    rid = "01234567-89ab-cdef-0123-456789abcdef"
    assert is_real_claude_resume_id(rid) is True
    assert normalize_claude_resume_id(f"  {rid}  ") == rid


def test_record_usage_persists_claude_resume() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="awb-usage-resume-"))
    store = store_for_test(tmp / "ops")
    op = store.create_operator("bob", "Bob")
    store.create_workspace(op, "default")
    rid = "11111111-2222-3333-4444-555555555555"
    desktop = "c6288946-de25-4932-b187-a780a40e92ef"
    row = store.record_usage(
        op,
        input_tokens=10,
        output_tokens=3,
        desktop_session_id=desktop,
        resume_id=rid,
        source="cc-mgr",
    )
    assert row["resume_id"] == rid
    sess = store.get_session(op, row["session_id"])
    assert sess is not None
    assert sess["resume_id"] == rid
    # second report reuses same usage bucket and keeps latest resume
    rid2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    row2 = store.record_usage(
        op,
        input_tokens=1,
        output_tokens=1,
        desktop_session_id=desktop,
        resume_id=rid2,
    )
    assert row2["session_id"] == row["session_id"]
    sess2 = store.get_session(op, row2["session_id"])
    assert sess2 is not None
    assert sess2["resume_id"] == rid2


def test_build_cmd_skips_fake_resume() -> None:
    rt = _runtime()
    cmd = rt._build_claude_cmd(
        {"resume_id": "resume_deadbeef"},
        {"input_text": "hi", "model": "", "permission_mode": ""},
    )
    assert "--resume" not in cmd


def test_build_cmd_applies_real_resume() -> None:
    rt = _runtime()
    rid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    cmd = rt._build_claude_cmd(
        {"resume_id": rid},
        {"input_text": "hi", "model": "", "permission_mode": ""},
    )
    assert "--resume" in cmd
    assert cmd[cmd.index("--resume") + 1] == rid


def test_run_turn_demo_does_not_persist_fake_resume() -> None:
    rt = _runtime(engine_mode="demo")
    store = rt.store
    op = store.create_operator("alice", "Alice")
    ws = store.create_workspace(op, "demo")
    sess = store.create_session(op, ws, title="t1")
    turn = store.create_turn(op, sess["id"], "hello")
    # Refresh session with workspace_path
    sess = store.get_session(op, sess["id"])
    assert sess is not None
    import threading

    stop = threading.Event()
    rt._run_turn(op, sess, turn, stop)
    after = store.get_session(op, sess["id"])
    assert after is not None
    # Must remain NULL — never invent resume_* placeholders.
    assert after.get("resume_id") in (None, "")


def test_compact_session_requires_real_resume() -> None:
    rt = _runtime(engine_mode="demo")
    store = rt.store
    op = store.create_operator("bob", "Bob")
    ws = store.create_workspace(op, "w1")
    sess = store.create_session(op, ws, title="t2")
    sess = store.get_session(op, sess["id"])
    assert sess is not None
    result = rt.compact_session(op, sess)
    assert result["ok"] is False
    assert result["noop"] is True
    assert result["code"] == "no_resume"


def test_compact_session_with_resume_runs_turn() -> None:
    rt = _runtime(engine_mode="demo")
    store = rt.store
    op = store.create_operator("carol", "Carol")
    ws = store.create_workspace(op, "w2")
    sess = store.create_session(op, ws, title="t3")
    real = "11111111-2222-3333-4444-555555555555"
    store.update_session(sess["id"], resume_id=real)
    sess = store.get_session(op, sess["id"])
    assert sess is not None
    result = rt.compact_session(op, sess, instructions="keep API decisions")
    # Demo engine records the /compact prompt as a note — not Claude, but proves
    # the control path creates a turn and returns a structured result.
    assert result["session_id"] == sess["id"]
    assert result["resume_id"] == real
    assert result["ok"] is True
    assert result.get("turn_id")


if __name__ == "__main__":
    test_fake_resume_prefix_rejected()
    test_real_resume_accepted()
    test_build_cmd_skips_fake_resume()
    test_build_cmd_applies_real_resume()
    test_run_turn_demo_does_not_persist_fake_resume()
    test_compact_session_requires_real_resume()
    test_compact_session_with_resume_runs_turn()
    print("ok")
