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
from awb_common.store.usage_metering import MeteredCall  # noqa: E402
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


def _call(sid: str, *, key="k1", esid=CLI_UUID, engine="claude", thread=None, tokens=100, at="2026-10-26T10:03:00+08:00", model="claude-opus-5-5[1m]", turn_group="g1"):
    return MeteredCall(
        key=key,
        session_id=sid,
        engine=engine,
        engine_session_id=esid,
        thread=thread or esid,
        created_at=at,
        model=model,
        input_tokens=tokens,
        output_tokens=5,
        turn_group=turn_group,
    )


def test_bound_lookup_is_one_batch(store) -> None:
    op, sid = _setup(store, "claude")
    assert store.metered_session_ids(op.id, {("claude", CLI_UUID)}) == {}
    store.bind_usage_session(op, sid, CLI_UUID)
    got = store.metered_session_ids(op.id, {("claude", CLI_UUID), ("codex", CLI_UUID), ("claude", "nope-1111")})
    assert got == {("claude", CLI_UUID): sid}


def test_calls_in_same_ten_minutes_fold_into_one_row_and_reingest_is_noop(store) -> None:
    op, sid = _setup(store, "claude")
    calls = [
        _call(sid, key="a", at="2026-10-26T10:01:00+08:00"),
        _call(sid, key="b", at="2026-10-26T10:09:59+08:00"),
        _call(sid, key="c", at="2026-10-26T10:10:00+08:00"),  # 下一个 10 分钟
    ]
    assert store.ingest_metered_calls(op, calls) == (3, 315)
    # 重读同一批（节点重启、记账文件重导）：一笔都不再记。
    assert store.ingest_metered_calls(op, calls) == (0, 0)
    # 同一段里后到的一笔累加进已有那一行。
    assert store.ingest_metered_calls(op, [_call(sid, key="d", at="2026-10-26T10:05:00+08:00", tokens=1)]) == (1, 6)
    turns = sorted(_turns(store), key=lambda t: t.created_at)
    assert [(t.created_at, t.input_tokens, t.output_tokens) for t in turns] == [
        ("2026-10-26T10:00:00+08:00", 201, 15),
        ("2026-10-26T10:10:00+08:00", 100, 5),
    ]
    assert all(t.session_id == sid and t.model == "claude-opus-5-5" and t.turn_group == "g1" for t in turns)
    # 进用户口径（用量页 / 额度只认 cc-mgr 来源）。
    assert all("source=cc-mgr]" in (t.note or "") for t in turns)


def test_codex_subagent_thread_gets_its_own_row(store) -> None:
    op, sid = _setup(store, "codex")
    calls = [
        _call(sid, key="r1", esid=THREAD, engine="codex", model="gpt-6-luna"),
        _call(sid, key="r2", esid=THREAD, engine="codex", thread="child-thread", model="gpt-6-luna"),
    ]
    store.ingest_metered_calls(op, calls)
    assert len(_turns(store)) == 2


def test_prune_drops_old_applied_keys(store) -> None:
    op, sid = _setup(store, "claude")
    store.ingest_metered_calls(op, [_call(sid, key="old")])
    assert store.prune_meter_applied("2000-01-01T00:00:00+08:00") == 0
    assert store.prune_meter_applied("2999-01-01T00:00:00+08:00") == 1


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
    assert store.metered_session_ids(op.id, {("claude", CLI_UUID)}) == {("claude", CLI_UUID): sid2}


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
    assert store.metered_session_ids(op.id, {("claude", "99999999-2222-3333-4444-555555555555")})
    assert store.get_session(op, sid)["resume_id"] == "99999999-2222-3333-4444-555555555555"


@pytest.mark.parametrize(("engine", "engine_session_id"), [("claude", CLI_UUID), ("codex", THREAD)])
def test_usage_bind_writes_resume_id_without_usage_report(store, engine: str, engine_session_id: str) -> None:
    # 第一轮中途断掉时 usage_report 发不出来，resume 只能靠 usage_bind 这一次写入。
    op, sid = _setup(store, engine)
    ctx = AuthContext(kind="operator", operator=op)
    _rpc(store).usage_bind(ctx, {"session_id": sid, "engine_session_id": engine_session_id})
    assert store.get_session(op, sid)["resume_id"] == engine_session_id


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
    meter = UsageMeter(store, codex_home=lambda _op: codex_home, ccmgr_dir=lambda _op: ccmgr, live_operator_ids=lambda: [])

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
    assert UsageMeter(store, codex_home=lambda _op: codex_home, ccmgr_dir=lambda _op: ccmgr, live_operator_ids=lambda: []).scan_once()["recorded"] == 0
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
    meter = UsageMeter(store, codex_home=lambda _op: home, ccmgr_dir=lambda _op: home / "none", live_operator_ids=lambda: [op.id])
    assert meter.scan_once()["recorded"] == 0
    with path.open("a") as f:
        f.write("\n")
    assert meter.scan_once()["recorded"] == 1


def test_unbound_rows_cost_one_lookup_per_operator_per_pass(store, tmp_path: Path) -> None:
    """旧客户端的会话一直不登记：每轮每个账号只查一次库，和挂着多少条记录无关。"""
    op, _sid = _setup(store, "codex")
    home = Path(op.personal_root) / "home" / "codex-home"
    lines = []
    for i in range(300):
        lines.append({"type": "turn_context", "payload": {"turn_id": f"t{i}", "model": "gpt-6-luna"}})
        lines.append(
            {
                "timestamp": "2026-10-26T02:00:00.000Z",
                "type": "token_usage_record",
                "payload": {"thread_id": THREAD, "session_id": THREAD, "turn_id": f"t{i}", "response_id": f"resp_{i}", "usage": {"input_tokens": 1}},
            }
        )
    _write(home / "sessions" / f"rollout-x-{THREAD}.jsonl", lines)
    calls = {"n": 0}
    real = store.metered_session_ids

    def counting(op_id, pairs):
        calls["n"] += 1
        return real(op_id, pairs)

    store.metered_session_ids = counting  # type: ignore[method-assign]
    meter = UsageMeter(store, codex_home=lambda _op: home, ccmgr_dir=lambda _op: home / "none", live_operator_ids=lambda: [])
    for _ in range(3):
        assert meter.scan_once()["pending"] == 300
    assert calls["n"] == 3


def test_idle_operators_are_only_scanned_in_the_full_pass(store, tmp_path: Path) -> None:
    op, sid = _setup(store, "codex")
    store.bind_usage_session(op, sid, THREAD)
    home = Path(op.personal_root) / "home" / "codex-home"
    meter = UsageMeter(store, codex_home=lambda _op: home, ccmgr_dir=lambda _op: home / "none", live_operator_ids=lambda: [])
    meter.scan_once()  # 第一轮是全量
    _write(home / "sessions" / f"rollout-x-{THREAD}.jsonl", _rollout_lines())
    assert meter.scan_once()["recorded"] == 0  # daemon 没在跑：等全量那一轮
    meter._last_full = 0.0
    assert meter.scan_once()["recorded"] == 1
