"""节点自己记账：绑定、幂等入账、两个引擎的记录文件解析。"""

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

# awb_common.ownership 在 import 时就取 POSIX 专用 flags，Windows 上会 AttributeError。
# 这里给 os 补上缺失的常量**并保持住**（with 块内 patch 会在退出时撤销，而常量是
# import 期读走的，撤销后本模块后续再 import 其它子模块照样炸）。不改产品代码。
for _name in ("O_DIRECTORY", "O_NOFOLLOW", "O_NONBLOCK"):
    if not hasattr(os, _name):
        setattr(os, _name, 0)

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


@pytest.mark.parametrize(("engine", "engine_session_id"), [("claude", CLI_UUID), ("codex", THREAD)])
def test_usage_bind_writes_resume_id(store, engine: str, engine_session_id: str) -> None:
    # 第一轮中途断掉时，冷启动也能拿到 usage_bind 写入的引擎会话号。
    op, sid = _setup(store, engine)
    ctx = AuthContext(kind="operator", operator=op)
    _rpc(store).usage_bind(ctx, {"session_id": sid, "engine_session_id": engine_session_id})
    assert store.get_session(op, sid)["resume_id"] == engine_session_id


# -- 记录文件 ------------------------------------------------------------------


def _write(path: Path, lines: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", newline="\n") as f:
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
    try:
        os.symlink(outside, root / "state" / "ccmgr")
    except OSError as exc:
        if getattr(exc, "winerror", None) != 1314:
            raise
        # Windows 无符号链接权限时用真实目录联接，仍验证越界目标不可读取。
        import subprocess

        subprocess.run(["cmd", "/c", "mklink", "/J", str(root / "state" / "ccmgr"), str(outside)], check=True, capture_output=True)
    assert take_claude_ledger(root / "state" / "ccmgr", root) == ([], [])


def test_claude_ledger_rejects_directory_outside_operator_tree(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    _write(outside / "usage-ledger.1.ingest", [_claude_line("x", 1)])
    assert take_claude_ledger(outside, tmp_path / "op") == ([], [])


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


# -- 换引擎后的记账归属 --------------------------------------------------------


def test_set_session_engine_rewrites_row_and_clears_resume(store) -> None:
    op, sid = _setup(store, "codex")
    ctx = AuthContext(kind="operator", operator=op)
    _rpc(store).usage_bind(ctx, {"session_id": sid, "engine_session_id": THREAD})
    assert store.get_session(op, sid)["resume_id"] == THREAD

    out = _rpc(store).session_set_engine(ctx, {"session_id": sid, "engine": "claude"})
    assert out["updated"] is True and out["previous_engine"] == "codex"
    row = store.get_session(op, sid)
    assert row["engine"] == "claude"
    # 上一引擎的原生会话号必须一起清：按新引擎解释它指向一条不存在的 transcript。
    assert row["resume_id"] is None


def test_set_session_engine_is_noop_when_unchanged(store) -> None:
    op, sid = _setup(store, "claude")
    ctx = AuthContext(kind="operator", operator=op)
    _rpc(store).usage_bind(ctx, {"session_id": sid, "engine_session_id": CLI_UUID})
    out = _rpc(store).session_set_engine(ctx, {"session_id": sid, "engine": "claude"})
    assert out["updated"] is False
    assert store.get_session(op, sid)["resume_id"] == CLI_UUID


def test_set_session_engine_rejects_missing_and_unknown_engine(store) -> None:
    from awb_node.rpc import RpcError

    op, sid = _setup(store, "codex")
    ctx = AuthContext(kind="operator", operator=op)
    with pytest.raises(RpcError):
        _rpc(store).session_set_engine(ctx, {"session_id": sid})
    with pytest.raises(RpcError):
        _rpc(store).session_set_engine(ctx, {"session_id": sid, "engine": "cODEX"})
    with pytest.raises(RpcError):
        _rpc(store).session_set_engine(ctx, {"session_id": "sess_nope", "engine": "claude"})


def test_usage_bind_reconciles_stale_engine_and_resumes_metering(store) -> None:
    """会话行停在旧引擎、实际跑新引擎：usage_bind 按实际引擎自愈，节点重新记得上账。

    复现的就是线上那条：会话按没有可用模型的引擎建了行，用户切到另一个引擎再发消息。
    不自愈时绑定落成 (codex, Claude 的 uuid)，节点按 (claude, uuid) 永远查不到、挂到
    TTL 过期后丢弃，额度完全不动。
    """
    op, sid = _setup(store, "codex")
    router = _rpc(store)
    ctx = AuthContext(kind="operator", operator=op)

    router.usage_bind(ctx, {"session_id": sid, "engine_session_id": CLI_UUID, "agent": "claude-code"})

    # 会话行被校正，绑定也落在新引擎下，节点这才认得出来。
    assert store.get_session(op, sid)["engine"] == "claude"
    assert store.metered_session_ids(op.id, {("claude", CLI_UUID)}) == {("claude", CLI_UUID): sid}


def test_usage_bind_without_agent_keeps_session_engine(store) -> None:
    """旧客户端不带 agent：不猜引擎，行为与从前一致（会话行、绑定都不动）。"""
    op, sid = _setup(store, "codex")
    router = _rpc(store)
    ctx = AuthContext(kind="operator", operator=op)
    router.usage_bind(ctx, {"session_id": sid, "engine_session_id": THREAD})
    assert store.get_session(op, sid)["engine"] == "codex"
    assert store.metered_session_ids(op.id, {("codex", THREAD)}) == {("codex", THREAD): sid}


def test_usage_bind_ignores_unknown_agent(store) -> None:
    """引擎名拼错 / 不认识：不猜、不改，保持现状。"""
    op, sid = _setup(store, "codex")
    _rpc(store).usage_bind(
        AuthContext(kind="operator", operator=op),
        {"session_id": sid, "engine_session_id": THREAD, "agent": "cODEX"},
    )
    assert store.get_session(op, sid)["engine"] == "codex"


def test_switch_then_bind_resumes_metering(store) -> None:
    """切引擎（session_set_engine）后按新引擎绑定，节点就能认出来并正常入账。"""
    op, sid = _setup(store, "codex")
    ctx = AuthContext(kind="operator", operator=op)
    _rpc(store).session_set_engine(ctx, {"session_id": sid, "engine": "claude"})
    _rpc(store).usage_bind(ctx, {"session_id": sid, "engine_session_id": CLI_UUID})
    assert store.metered_session_ids(op.id, {("claude", CLI_UUID)}) == {("claude", CLI_UUID): sid}
    assert store.ingest_metered_calls(op, [_call(sid)]) == (1, 105)
    assert _turns(store)[0].session_id == sid


@pytest.mark.parametrize("bound", [False, True])
def test_client_token_report_rpc_is_unavailable(store, bound: bool) -> None:
    from awb_node.rpc import RpcError, RpcRouter

    op, sid = _setup(store, "claude")
    router = RpcRouter(store)
    ctx = AuthContext(kind="operator", operator=op)
    if bound:
        router.dispatch(ctx, "usage_bind", {"session_id": sid, "engine_session_id": CLI_UUID})
    with pytest.raises(RpcError, match="unknown method") as exc:
        router.dispatch(ctx, "usage_report", {"session_id": sid, "usage": {"input_tokens": 999}})
    assert exc.value.code == "unknown_method"
    assert _turns(store) == []


@pytest.mark.parametrize("engine", ["claude", "codex"])
@pytest.mark.parametrize("workspace", ["default", "ssh-scratch"])
def test_collaboration_lead_and_workers_are_metered_once(store, engine: str, workspace: str) -> None:
    from datetime import datetime, timezone
    from awb_common.admin import platform_settings
    from awb_common.quota import token as quota

    op = store.create_operator("collab", "Collaboration")
    store.update_operator(op.id, token_quota_5h=10000)
    op = store.get_operator(op.id)
    ws = store.create_workspace(op, workspace)
    root = Path(op.personal_root)
    home, ledger = root / "home" / "codex-home", root / "state" / "ccmgr"
    now = datetime.now(timezone.utc).isoformat()
    expected = {}
    pairs = []
    platform_settings.configure(store=store, settings=None)
    try:
        quota.ensure_can_send(op, store)
        for i, role in enumerate(("lead", "worker-1", "worker-2"), 1):
            sid = store.create_session(op, ws, title=role, engine=engine)["id"]
            esid = f"{i:08d}-2222-3333-4444-555555555555"
            _rpc(store).usage_bind(AuthContext(kind="operator", operator=op), {
                "session_id": sid, "engine_session_id": esid,
            })
            pairs.append((engine, esid))
            if engine == "claude":
                row = {**_claude_line(f"call-{i}", i * 10), "engineSessionId": esid, "ts": now}
                _write(ledger / LEDGER_NAME, [row])
                expected[sid] = i * 10 + 1
            else:
                rows = _rollout_lines()
                rows[1]["timestamp"] = now
                rows[1]["payload"].update(session_id=esid, thread_id=esid, response_id=f"resp-{i}",
                    usage={"input_tokens": i * 100, "cached_input_tokens": 40, "cache_write_input_tokens": 10, "output_tokens": 5})
                expected[sid] = i * 100 + 5
                if role == "worker-2":
                    # 引擎子线程属于这个 Worker，使用另一模型，不混入 Lead。
                    rows += [{"type": "turn_context", "payload": {"turn_id": "child-turn", "model": "gpt-child"}},
                        {"timestamp": now, "type": "token_usage_record", "payload": {
                            "session_id": esid, "thread_id": "child", "turn_id": "child-turn", "response_id": "resp-child",
                            "usage": {"input_tokens": 30, "output_tokens": 1}}}]
                    expected[sid] += 31
                _write(home / "sessions" / f"rollout-{esid}.jsonl", rows)

        def meter():
            return UsageMeter(store, codex_home=lambda _: home, ccmgr_dir=lambda _: ledger, live_operator_ids=lambda: [op.id])

        collector = meter()
        collector.scan_once()
        collector.scan_once()
        assert store.metered_session_ids(op.id, pairs) == dict(zip(pairs, expected))
        report = store.operator_usage(op.name, days=1, slim=True, history=True)
        by_session = {r["session_id"]: int(r["total_tokens"]) for r in report["task_daily"]}
        assert by_session == expected
        total = sum(expected.values())
        assert store.token_usage_since(op.id, now[:10]) == total
        assert quota.status(op, store)["used"] == total
        assert collector.scan_once()["recorded"] == 0
        assert meter().scan_once()["recorded"] == 0
        assert quota.status(op, store)["used"] == total
        assert sum(t.input_tokens + t.output_tokens + t.cache_read_tokens + t.cache_creation_tokens for t in _turns(store)) == total
    finally:
        quota.invalidate(op.id)
        platform_settings.configure(store=None, settings=None)


@pytest.mark.parametrize(("engine", "esid"), [("claude", CLI_UUID), ("codex", THREAD)])
def test_team_completion_does_not_repeat_node_metered_tokens(store, engine: str, esid: str) -> None:
    from awb_node.team.engines import TurnResult
    from awb_node.team.runner import TeamRunner

    op, sid = _setup(store, engine)
    assert store.session_is_metered(op.id, sid) is False
    _rpc(store).usage_bind(AuthContext(kind="operator", operator=op), {
        "session_id": sid, "engine_session_id": esid,
    })
    assert store.session_is_metered(op.id, sid) is True
    store.ingest_metered_calls(op, [_call(sid, engine=engine, esid=esid)])
    runner = TeamRunner.__new__(TeamRunner)
    runner.store = store
    runner.record_usage(op, sid, {"engine": engine, "run_id": "r1"},
        TurnResult(session_id=esid, usage={"input_tokens": 100, "output_tokens": 5}))
    turns = _turns(store)
    assert len(turns) == 1
    assert (turns[0].input_tokens, turns[0].output_tokens) == (100, 5)
    assert store.get_session(op, sid)["resume_id"] == esid
