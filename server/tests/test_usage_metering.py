"""节点自己记账：绑定、幂等入账、已绑定会话忽略客户端 token、两个引擎的记录文件解析。"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest
from sqlalchemy import func, select

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.store.models import TurnRow  # noqa: E402
from awb_common.store.types import AuthContext  # noqa: E402
from awb_node.usage_meter import (  # noqa: E402
    LEDGER_NAME,
    UsageMeter,
    take_claude_ledger,
)
from test_usage_session_binding import sqlite_node_store  # noqa: E402

CLI_UUID = "11111111-2222-3333-4444-555555555555"
THREAD = "01a11f9a-d678-7193-90b2-de889e3240f8"


@pytest.fixture()
def store(tmp_path: Path):
    return sqlite_node_store(tmp_path / "operators")


def _setup(store, engine: str):
    op = store.create_operator("alice", "Alice")
    ws = store.get_workspace(op, "default") or store.create_workspace(op, "default")
    sess = store.create_session(op, ws, title="acc", engine=engine)
    return op, sess["id"]


def _turns(store) -> list[TurnRow]:
    with store._session() as s:
        return list(s.scalars(select(TurnRow)).all())


def _row(store, op, *, key="k1", esid=CLI_UUID, engine="claude", tokens=100):
    return store.record_metered_usage(
        op,
        key=key,
        engine=engine,
        engine_session_id=esid,
        created_at="2026-10-26T10:00:00+08:00",
        model="claude-opus-5-5[1m]",
        input_tokens=tokens,
        output_tokens=5,
    )


def test_unbound_until_bound_then_recorded_once(store) -> None:
    op, sid = _setup(store, "claude")
    assert _row(store, op) == "unbound"
    assert store.bind_usage_session(op, sid, CLI_UUID)["metered"] is True
    assert _row(store, op) == "recorded"
    # 同一笔再导一次（节点重启后重读）不重复记账。
    assert _row(store, op) == "duplicate"
    turns = _turns(store)
    assert len(turns) == 1
    assert turns[0].session_id == sid and turns[0].input_tokens == 100
    assert turns[0].created_at == "2026-10-26T10:00:00+08:00"
    assert turns[0].model == "claude-opus-5-5"
    # 进用户口径（用量页 / 额度只认 cc-mgr 来源）。
    assert "source=cc-mgr]" in (turns[0].note or "")


def test_bind_rejects_placeholder_and_foreign_session(store) -> None:
    op, sid = _setup(store, "codex")
    with pytest.raises(ValueError):
        store.bind_usage_session(op, sid, "<pending>")
    with pytest.raises(ValueError):
        store.bind_usage_session(op, "sess_nope", THREAD)
    other = store.create_operator("bob", "Bob")
    with pytest.raises(ValueError):
        store.bind_usage_session(other, sid, THREAD)


def test_rebind_moves_engine_session_to_latest(store) -> None:
    op, sid = _setup(store, "claude")
    ws = store.get_workspace(op, "default")
    sid2 = store.create_session(op, ws, title="acc2", engine="claude")["id"]
    store.bind_usage_session(op, sid, CLI_UUID)
    store.bind_usage_session(op, sid2, CLI_UUID)
    assert store.metered_session_id(op.id, "claude", CLI_UUID) == sid2


def _rpc(store):
    from awb_node.rpc import RpcRouter

    router = RpcRouter.__new__(RpcRouter)
    router.store = store  # type: ignore[attr-defined]
    return router


def test_usage_report_on_metered_session_records_no_tokens(store) -> None:
    op, sid = _setup(store, "claude")
    router = _rpc(store)
    ctx = AuthContext(kind="operator", operator=op)
    # 未绑定：照旧记账（旧客户端、直接调接口的脚本）。
    assert router.usage_report(ctx, {"session_id": sid, "usage": {"input_tokens": 7}})["recorded"] is True
    router.usage_bind(ctx, {"session_id": sid, "engine_session_id": CLI_UUID})
    out = router.usage_report(
        ctx, {"session_id": sid, "resume_id": "99999999-2222-3333-4444-555555555555", "usage": {"input_tokens": 7}}
    )
    assert out == {"recorded": False, "reason": "server_metered"}
    assert len(_turns(store)) == 1
    # 报上来的新引擎会话号顺手绑上，resume 照旧同步。
    assert store.metered_session_id(op.id, "claude", "99999999-2222-3333-4444-555555555555") == sid
    assert store.get_session(op, sid)["resume_id"] == "99999999-2222-3333-4444-555555555555"


# -- 记录文件 ------------------------------------------------------------------


def _write(path: Path, lines: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as f:
        for obj in lines:
            f.write(json.dumps(obj) + "\n")


def _claude_line(key: str, tokens: int) -> dict:
    return {
        "id": key,
        "ts": "2026-10-26T02:00:00.000Z",
        "engineSessionId": CLI_UUID,
        "model": "claude-opus-5-5",
        "input": tokens,
        "output": 1,
        "cacheRead": 0,
        "cacheCreate": 0,
        "turnGroup": "g1",
    }


def test_claude_ledger_rotates_then_ingests_next_pass(tmp_path: Path) -> None:
    root = tmp_path / "op"
    ledger = root / "state" / "ccmgr"
    _write(ledger / LEDGER_NAME, [_claude_line("a", 10)])
    rows, done = take_claude_ledger(ledger, root, now_ms=1)
    # 第一轮只改名，正在写的行留到下一轮读。
    assert rows == [] and done == []
    assert not (ledger / LEDGER_NAME).exists()
    _write(ledger / LEDGER_NAME, [_claude_line("b", 20)])
    rows, done = take_claude_ledger(ledger, root, now_ms=2)
    assert [r.key for r in rows] == ["a"] and rows[0].created_at == "2026-10-26T10:00:00+08:00"
    assert len(done) == 1


def test_claude_ledger_ignores_symlink_outside_operator_tree(tmp_path: Path) -> None:
    root = tmp_path / "op"
    outside = tmp_path / "outside"
    _write(outside / "usage-ledger.1.ingest", [_claude_line("x", 1)])
    (root / "state").mkdir(parents=True)
    os.symlink(outside, root / "state" / "ccmgr")
    assert take_claude_ledger(root / "state" / "ccmgr", root) == ([], [])


def _rollout_lines() -> list[dict]:
    usage = {"input_tokens": 1000, "cached_input_tokens": 600, "cache_write_input_tokens": 100, "output_tokens": 50}
    return [
        {"type": "turn_context", "payload": {"turn_id": "t1", "model": "gpt-6-luna"}},
        {
            "timestamp": "2026-10-26T02:00:00.000Z",
            "type": "token_usage_record",
            "payload": {"thread_id": "child", "session_id": THREAD, "turn_id": "t1", "root_turn_id": "r1", "response_id": "resp_1", "usage": usage},
        },
    ]


def test_meter_scans_both_engines_and_waits_for_binding(store, tmp_path: Path) -> None:
    op, codex_sid = _setup(store, "codex")
    ws = store.get_workspace(op, "default")
    claude_sid = store.create_session(op, ws, title="acc-c", engine="claude")["id"]
    root = Path(op.personal_root)
    codex_home = root / "home" / "codex-home"
    ccmgr = root / "state" / "ccmgr"
    _write(codex_home / "sessions" / "2026" / "10" / "26" / f"rollout-x-{THREAD}.jsonl", _rollout_lines())
    _write(ccmgr / LEDGER_NAME, [_claude_line("a", 10)])
    meter = UsageMeter(store, codex_home=lambda _op: codex_home, ccmgr_dir=lambda _op: ccmgr)

    first = meter.scan_once()
    assert first == {"recorded": 0, "pending": 1}  # codex 那笔等绑定；claude 文件刚改名

    store.bind_usage_session(op, codex_sid, THREAD)
    store.bind_usage_session(op, claude_sid, CLI_UUID)
    assert meter.scan_once()["recorded"] == 2
    assert meter.scan_once()["recorded"] == 0  # 都读过了，不重复

    by_engine = {t.engine: t for t in _turns(store)}
    cx = by_engine["codex"]
    assert (cx.session_id, cx.model, cx.input_tokens, cx.cache_read_tokens, cx.cache_creation_tokens, cx.output_tokens) == (
        codex_sid,
        "gpt-6-luna",
        300,
        600,
        100,
        50,
    )
    assert cx.turn_group == "r1"
    assert by_engine["claude"].session_id == claude_sid

    # 节点重启：偏移丢了，重读同一份 rollout 也不重复记账。
    assert UsageMeter(store, codex_home=lambda _op: codex_home, ccmgr_dir=lambda _op: ccmgr).scan_once()["recorded"] == 0
    with store._session() as s:
        assert s.scalar(select(func.count()).select_from(TurnRow)) == 2


def test_rollout_partial_last_line_waits_for_newline(store, tmp_path: Path) -> None:
    op, sid = _setup(store, "codex")
    store.bind_usage_session(op, sid, THREAD)
    home = Path(op.personal_root) / "home" / "codex-home"
    path = home / "sessions" / f"rollout-x-{THREAD}.jsonl"
    lines = _rollout_lines()
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(lines[0]) + "\n" + json.dumps(lines[1]))  # 最后一行还没写完
    meter = UsageMeter(store, codex_home=lambda _op: home, ccmgr_dir=lambda _op: home / "none")
    assert meter.scan_once()["recorded"] == 0
    with path.open("a") as f:
        f.write("\n")
    assert meter.scan_once()["recorded"] == 1
