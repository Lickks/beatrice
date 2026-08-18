#!/usr/bin/env python3
"""Unit tests for Claude resume-id validation and usage persistence."""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

_SERVER = Path(__file__).resolve().parent
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.resume_id import (  # noqa: E402
    is_real_claude_resume_id,
    normalize_claude_resume_id,
)
from awb_server.test_mysql_util import store_for_test  # noqa: E402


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
    resume_id = "01234567-89ab-cdef-0123-456789abcdef"
    assert is_real_claude_resume_id(resume_id) is True
    assert normalize_claude_resume_id(f"  {resume_id}  ") == resume_id


def test_record_usage_persists_claude_resume() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="awb-usage-resume-"))
    store = store_for_test(tmp / "ops")
    operator = store.create_operator("bob", "Bob")
    store.create_workspace(operator, "default")
    resume_id = "11111111-2222-3333-4444-555555555555"
    desktop_session_id = "c6288946-de25-4932-b187-a780a40e92ef"
    row = store.record_usage(
        operator,
        input_tokens=10,
        output_tokens=3,
        desktop_session_id=desktop_session_id,
        resume_id=resume_id,
        source="cc-mgr",
    )
    assert row["resume_id"] == resume_id
    session = store.get_session(operator, row["session_id"])
    assert session is not None
    assert session["resume_id"] == resume_id

    next_resume_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    next_row = store.record_usage(
        operator,
        input_tokens=1,
        output_tokens=1,
        desktop_session_id=desktop_session_id,
        resume_id=next_resume_id,
    )
    assert next_row["session_id"] == row["session_id"]
    next_session = store.get_session(operator, next_row["session_id"])
    assert next_session is not None
    assert next_session["resume_id"] == next_resume_id


if __name__ == "__main__":
    test_fake_resume_prefix_rejected()
    test_real_resume_accepted()
    test_record_usage_persists_claude_resume()
    print("ok")
