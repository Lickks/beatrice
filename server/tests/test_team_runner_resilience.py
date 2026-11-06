"""节点 Team 运行的收尾韧性：收尾某步抛错也要上报结果并结束；连不上控制面 / cc-mgr 报可重试的原因；
turn 建好前到的插话等这一轮开始再投；上传解压被打断后能再解压，且不跟 operator 放的软链。"""

from __future__ import annotations

import os
import time
import urllib.error
import zipfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import awb_node.team.runner as runner_mod
from awb_node.team import repos
from awb_node.team.engines import ClaudeTurn, TurnRequest, TurnResult
from awb_node.team.runner import CPClient, CPError, RunExecution, TeamRunner
from awb_node.workspace import fs as fsmod


class RecordingCP:
    def __init__(self) -> None:
        self.posts: list[tuple[str, dict[str, Any]]] = []

    def post(self, path: str, body: dict[str, Any], **_: object) -> Any:
        self.posts.append((path, body))
        return {}


def _execution(cp: RecordingCP, **runner_attrs: Any) -> RunExecution:
    runner = SimpleNamespace(cp=cp, **runner_attrs)
    return RunExecution(runner, {"run_id": "trn_abcdef123456", "engine": "claude"})  # type: ignore[arg-type]


def test_wrap_up_reports_result_even_if_a_cleanup_step_raises() -> None:
    """记用量这一步抛错：结果照样上报，运行标成 finished（否则节点一直把它报成 running）。"""
    cp = RecordingCP()

    def boom(*_: object) -> None:
        raise RuntimeError("store down")

    ex = _execution(cp, record_usage=boom, mark_quota_stop=lambda *a: None)
    ex._wrap_up(SimpleNamespace(), TurnResult(failure_reason="timeout", error="x"),
                SimpleNamespace(session_id=None), node_session_id="ns_1", cwd=None, branch=None,
                prepared={}, gc_dir=None)
    assert [p for p, _ in cp.posts] == ["/node/v1/runs/trn_abcdef123456/fail"]


def test_run_marks_finished_when_wrap_up_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    cp = RecordingCP()
    ex = _execution(cp, operator_for=lambda payload: (_ for _ in ()).throw(RuntimeError("no operator")))
    monkeypatch.setattr(RunExecution, "_wrap_up", lambda self, *a, **k: (_ for _ in ()).throw(RuntimeError("x")))
    monkeypatch.setattr(runner_mod, "CLOSE_FLUSH_RETRY_SEC", (0,))
    with pytest.raises(RuntimeError):
        ex.run()
    assert ex.status == "finished"


def test_cp_unreachable_is_a_retryable_cp_error(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(*_: object, **__: object) -> Any:
        raise urllib.error.URLError(ConnectionRefusedError("refused"))

    monkeypatch.setattr(runner_mod.urllib.request, "urlopen", refuse)
    client = CPClient(SimpleNamespace(control_plane_url="http://cp", node_id="n1"), "cred")
    with pytest.raises(CPError) as info:
        client.post("/node/v1/poll", {})
    assert info.value.code == "cp_unreachable"


def test_claude_turn_reports_runtime_recovery_when_ccmgr_unreachable() -> None:
    """cc-mgr 起不来 / 连不上：和中途断开一样报 runtime_recovery（可重试），和 Codex 一致。"""

    def down(_op: object) -> Path:
        raise OSError("no daemon socket")

    req = TurnRequest(session_key="k", cwd="/tmp", model="m", prompt="p", brief="", env={}, mcp_servers={})
    sink = SimpleNamespace(message=lambda *a, **k: None)
    result = ClaudeTurn(ccmgr=SimpleNamespace(ensure_daemon=down), operator=None, req=req, sink=sink).run()
    assert result.failure_reason == "runtime_recovery"


def test_steer_before_turn_waits_until_turn_accepts(monkeypatch: pytest.MonkeyPatch) -> None:
    """turn 建好前到的插话先排队；turn 起来后等它真正开始（steer 返回 True）再投，只确认一次送达。"""
    cp = RecordingCP()
    ex = _execution(cp)
    ex.steer("sup_1", "补充一句")
    assert ex._pending_steers == [("sup_1", "补充一句")]
    attempts = iter([False, False, True])
    ex.turn = SimpleNamespace(steer=lambda _text: next(attempts))
    monkeypatch.setattr(runner_mod.time, "sleep", lambda _s: None)
    ex._steer_when_ready("sup_1", "补充一句")
    assert cp.posts == [("/node/v1/supplements/sup_1/ack", {"delivered": True, "error": None})]


def _zip(path: Path) -> Path:
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("src/main.py", "print(1)\n")
    return path


def _upload_op(tmp_path: Path) -> SimpleNamespace:
    return SimpleNamespace(unix_uid=os.getuid(), unix_gid=os.getgid(), personal_root=str(tmp_path))


def test_extract_upload_recovers_from_interrupted_previous_attempt(tmp_path: Path) -> None:
    """上次解压被打断留下了临时目录：它不算工作区内容，这次照样解压，残留被清掉。"""
    ws = tmp_path / "workspaces" / "w1"
    (ws / fsmod.AWB_UPLOAD_TMP_DIR_NAME).mkdir(parents=True)
    (ws / fsmod.AWB_UPLOAD_TMP_DIR_NAME / "team-project.zip").write_bytes(b"partial")
    blob = _zip(tmp_path / "blob.zip")
    assert not any(p.name != fsmod.AWB_UPLOAD_TMP_DIR_NAME for p in ws.iterdir())
    repos._extract_upload(_upload_op(tmp_path), ws, blob)  # type: ignore[arg-type]
    assert (ws / "src" / "main.py").read_text() == "print(1)\n"
    assert not (ws / fsmod.AWB_UPLOAD_TMP_DIR_NAME).exists()


def test_extract_upload_does_not_follow_symlinked_tmp_dir(tmp_path: Path) -> None:
    """operator 把临时目录换成指向别处的软链：只删链接本身，zip 不会写到链接指向的地方。"""
    ws = tmp_path / "workspaces" / "w1"
    ws.mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    (ws / fsmod.AWB_UPLOAD_TMP_DIR_NAME).symlink_to(outside)
    repos._extract_upload(_upload_op(tmp_path), ws, _zip(tmp_path / "blob.zip"))  # type: ignore[arg-type]
    assert list(outside.iterdir()) == []
    assert (ws / "src" / "main.py").exists()


def test_poll_reports_latest_memory_sample():
    """长轮询带上最近一次内存采样：控制面按它决定还能放几条新运行。"""
    sample = {"at": time.time() - 5, "mem_total": 16, "mem_available": 9, "psi_memory_full_avg10": 0.0}
    runner = TeamRunner(resources=lambda: sample, settings=SimpleNamespace(), store=None, ccmgr=None, codex=None,
                        credential="")
    sent = []

    def post(path, body, timeout):
        sent.append((path, body))
        runner._stop.set()
        return {}

    runner.cp.post = post
    runner._loop()
    (path, body), = sent
    assert path == "/node/v1/poll" and body["runs"] == [] and body["command_results"] == []
    assert {k: v for k, v in body["resources"].items() if k != "age_sec"} == sample
    assert 4 <= body["resources"]["age_sec"] < 30


def test_wrap_up_logs_rejected_report_in_one_line(caplog: pytest.LogCaptureFixture) -> None:
    """CP 拒收回报（运行已不存在）只记一行带错误码的 WARNING，不带堆栈。"""
    class RejectingCP(RecordingCP):
        def post(self, path: str, body: dict[str, Any], **_: object) -> Any:
            raise CPError("run not found", "team_run_not_found", 404)

    ex = _execution(RejectingCP(), record_usage=lambda *a: None, mark_quota_stop=lambda *a: None)
    with caplog.at_level("WARNING", logger="awb.team.runner"):
        ex._wrap_up(SimpleNamespace(), TurnResult(failure_reason="timeout", error="x"),
                    SimpleNamespace(session_id=None), node_session_id="ns_1", cwd=None, branch=None,
                    prepared={}, gc_dir=None)
    rejected = [r for r in caplog.records if "final report rejected" in r.getMessage()]
    assert len(rejected) == 1 and rejected[0].levelname == "WARNING" and not rejected[0].exc_info
    assert "404" in rejected[0].getMessage() and "team_run_not_found" in rejected[0].getMessage()
