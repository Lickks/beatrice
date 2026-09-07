#!/usr/bin/env python3
"""Unit tests for Claude resume-id validation and usage persistence."""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.resume_id import (  # noqa: E402
    is_real_claude_resume_id,
    normalize_claude_resume_id,
)
from test_mysql_util import store_for_test  # noqa: E402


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


def test_record_usage_writes_actual_engine_on_fallback_session() -> None:
    """兜底记账会话(没有可绑定的 session_id / desktop_session_id 时新建的
    "usage" 桶)过去恒为 engine='claude',codex 上报的用量会被记成 claude 的
    会话。record_usage 现在按调用方传入的 engine 写,默认值仍是 'claude'
    (保持既有调用方不传这个新参数时行为不变)。"""
    tmp = Path(tempfile.mkdtemp(prefix="awb-usage-engine-"))
    store = store_for_test(tmp / "ops")
    operator = store.create_operator("carol", "Carol")
    store.create_workspace(operator, "default")

    default_row = store.record_usage(operator, input_tokens=1, output_tokens=1)
    default_session = store.get_session(operator, default_row["session_id"])
    assert default_session is not None
    assert default_session["engine"] == "claude"

    codex_row = store.record_usage(
        operator,
        input_tokens=5,
        output_tokens=2,
        desktop_session_id="d1111111-2222-3333-4444-555555555555",
        engine="codex",
    )
    codex_session = store.get_session(operator, codex_row["session_id"])
    assert codex_session is not None
    assert codex_session["engine"] == "codex"

    # turns 自己也要带 engine：管理端拆 token 归属不该被迫 join sessions 或解析 note。
    assert default_row["engine"] == "claude"
    assert codex_row["engine"] == "codex"
    with store._conn() as conn:  # noqa: SLF001 — 直接读列，验的就是落库形态
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, engine FROM turns WHERE id IN (%s, %s)",
                (default_row["turn_id"], codex_row["turn_id"]),
            )
            by_id = {r["id"]: r["engine"] for r in cur.fetchall()}
    assert by_id[default_row["turn_id"]] == "claude"
    assert by_id[codex_row["turn_id"]] == "codex"


def test_create_session_rejects_unknown_engine() -> None:
    """engine 不校验的话 "cODEX" 会原样落库，之后每处按 engine == "codex" 分流的
    判断都静默走进 claude 分支——不报错，只是全程用错引擎。"""
    tmp = Path(tempfile.mkdtemp(prefix="awb-engine-enum-"))
    store = store_for_test(tmp / "ops")
    operator = store.create_operator("dave", "Dave")
    ws = store.create_workspace(operator, "default")

    for bad in ("cODEX", "Claude", "gpt", ""):
        try:
            store.create_session(operator, ws, title="t", engine=bad)
        except ValueError as e:
            assert "engine" in str(e)
        else:  # pragma: no cover
            raise AssertionError(f"engine={bad!r} 应当被拒")

    for good in ("claude", "codex"):
        row = store.create_session(operator, ws, title="t", engine=good)
        assert row["engine"] == good


if __name__ == "__main__":
    test_fake_resume_prefix_rejected()
    test_real_resume_accepted()
    test_record_usage_persists_claude_resume()
    print("ok")
