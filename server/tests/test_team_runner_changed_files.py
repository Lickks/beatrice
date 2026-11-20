"""运行结束上报带 ``changed_files``；SSH 主机名单写进 target 文件。"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from awb_common.store.types import Operator
from awb_node.team import repos, runner as runner_mod
from awb_node.team.engines import EngineError, TurnResult
from awb_node.team.runner import RunExecution, TeamRunner

GIT_ID = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@x"}


def sh(cwd: Path, *args: str) -> str:
    env = {"PATH": os.environ["PATH"], "HOME": str(cwd), "GIT_CONFIG_NOSYSTEM": "1", **GIT_ID}
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout.strip()


@pytest.fixture
def work(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    def fake_run_git(settings, operator, args, *, cwd, config, timeout):  # noqa: ANN001
        p = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, timeout=timeout,
                           env={"PATH": os.environ["PATH"], "HOME": str(tmp_path), "GIT_CONFIG_NOSYSTEM": "1", **GIT_ID})
        return p.returncode, p.stdout, p.stderr

    monkeypatch.setattr(repos, "run_git", fake_run_git)
    origin = tmp_path / "origin"
    origin.mkdir()
    sh(origin, "init", "-q", "-b", "main")
    for name in ("keep.txt", "old name.txt", "gone.txt"):
        (origin / name).write_text(f"{name}\n")
    sh(origin, "add", "-A")
    sh(origin, "commit", "-q", "-m", "init")
    clone = tmp_path / "clone"
    sh(tmp_path, "clone", "-q", str(origin), str(clone))
    sh(clone, "checkout", "-q", "-b", "agent/e/t1")
    op = Operator(id="op1", name="emp", display_name="Emp", personal_root=str(tmp_path), created_at="t")
    runner = SimpleNamespace(settings=None)
    return SimpleNamespace(origin=origin, clone=clone, op=op, runner=runner,
                           files=lambda **kw: TeamRunner.changed_files(runner, op, str(clone), **kw))


def test_lists_added_removed_and_both_sides_of_a_rename(work: SimpleNamespace) -> None:
    assert work.files(base_ref="origin/HEAD") == {"changed_files": []}
    sh(work.clone, "mv", "old name.txt", "new.txt")
    sh(work.clone, "rm", "-q", "gone.txt")
    (work.clone / "sub").mkdir()
    (work.clone / "sub" / "中文.txt").write_text("x\n")
    sh(work.clone, "add", "-A")
    sh(work.clone, "commit", "-q", "-m", "work")
    got = work.files(base_ref="origin/HEAD")
    assert sorted(got["changed_files"]) == sorted(["gone.txt", "new.txt", "old name.txt", "sub/中文.txt"])
    assert "changed_files_truncated" not in got


def test_base_is_the_merge_base_not_the_moving_tip(work: SimpleNamespace) -> None:
    (work.clone / "mine.txt").write_text("m\n")
    sh(work.clone, "add", "-A")
    sh(work.clone, "commit", "-q", "-m", "mine")
    (work.origin / "theirs.txt").write_text("t\n")
    sh(work.origin, "add", "-A")
    sh(work.origin, "commit", "-q", "-m", "theirs")
    sh(work.clone, "fetch", "-q", "origin")
    assert work.files(base_ref="origin/main") == {"changed_files": ["mine.txt"]}
    # 没给基点 / 基点不存在：退回 origin/HEAD、origin/main
    assert work.files(base_ref=None) == {"changed_files": ["mine.txt"]}
    assert work.files(base_ref="origin/nope") == {"changed_files": ["mine.txt"]}


def test_truncates_and_never_raises(work: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    for i in range(3):
        (work.clone / f"f{i}.txt").write_text("x\n")
    sh(work.clone, "add", "-A")
    sh(work.clone, "commit", "-q", "-m", "three")
    monkeypatch.setattr(runner_mod, "CHANGED_FILES_LIMIT", 2)
    got = work.files(base_ref="origin/HEAD")
    assert len(got["changed_files"]) == 2 and got["changed_files_truncated"] is True

    assert TeamRunner.changed_files(work.runner, work.op, str(work.clone / "missing"), base_ref="origin/HEAD") == {}
    sh(work.clone, "remote", "remove", "origin")
    assert work.files(base_ref="origin/HEAD") == {}


def _execution(work: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, result: Any, *, branch: str | None) -> list[tuple[str, dict]]:
    posts: list[tuple[str, dict]] = []
    def post(path: str, body: dict, **_kwargs: Any) -> dict:
        posts.append((path, body))
        if path.endswith("/claim"):
            assert body == {"run_token": "token-r1"}
            return {"accepted": True}
        if path.endswith("/start"):
            assert body["run_token"] == "token-r1"
            return {"status": "running"}
        return {}

    cp = SimpleNamespace(post=post)
    real = TeamRunner.changed_files

    runner = SimpleNamespace(
        cp=cp, settings=None, ccmgr=None, codex=None, gc=SimpleNamespace(enter=lambda op, p: None, leave=lambda *a: None),
        operator_for=lambda payload: work.op,
        prepare_workspace=lambda op, payload: {"cwd": str(work.clone), "workspace": "ws", "branch": branch,
                                               "repo": str(work.clone), "base_ref": "origin/HEAD"},
        create_session=lambda *a: "nsid", admit_payer=lambda *a: None,
        build_turn_request=lambda *a, **k: SimpleNamespace(env={}),
        record_usage=lambda *a: None, commit_leftovers=lambda *a, **k: None,
        push_branch=lambda op, payload, prepared, br: {"ok": True, "sha": "abc"},
        changed_files=lambda *a, **k: real(SimpleNamespace(settings=None), *a, **k),
        store=SimpleNamespace(bind_usage_session=lambda *a: None),
    )
    monkeypatch.setattr(runner_mod, "MessageSink", lambda *a, **k: SimpleNamespace(
        close=lambda: None, session_id=None, work_dir=None, on_session=None))

    class Turn:
        def run(self) -> TurnResult:
            if isinstance(result, Exception):
                raise result
            return result

    monkeypatch.setattr(runner_mod, "make_turn", lambda *a, **k: Turn())
    run = RunExecution(runner, {"run_id": "r1", "run_token": "token-r1", "engine": "claude", "employee": {"user_id": "u"}})
    run.run()
    return posts


def test_complete_and_fail_reports_carry_changed_files(work: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    (work.clone / "x.txt").write_text("x\n")
    sh(work.clone, "add", "-A")
    sh(work.clone, "commit", "-q", "-m", "x")

    path, body = _execution(work, monkeypatch, TurnResult(output="done"), branch="agent/e/t1")[-1]
    assert path == "/node/v1/runs/r1/complete" and body["changed_files"] == ["x.txt"]
    assert body["push"] == {"ok": True, "sha": "abc"}

    # 失败的运行也推分支：做了一半的东西不留在工位里
    path, body = _execution(work, monkeypatch, EngineError("boom"), branch="agent/e/t1")[-1]
    assert path == "/node/v1/runs/r1/fail" and body["changed_files"] == ["x.txt"]
    assert body["push"] == {"ok": True, "sha": "abc"}

    # 不是 git 工位（没有任务分支）不带改动文件、不推
    _, body = _execution(work, monkeypatch, TurnResult(output="done"), branch=None)[-1]
    assert "changed_files" not in body and body["push"] is None


def _runner_with_home(tmp_path: Path) -> tuple[TeamRunner, Operator]:
    root = tmp_path / "op"
    (root / "home").mkdir(parents=True)
    op = Operator(id="op1", name="emp", display_name="Emp", personal_root=str(root), created_at="t",
                  unix_uid=os.getuid(), unix_gid=os.getgid(), home_dir=str(root / "home"))
    return TeamRunner(resources=lambda: None, settings=SimpleNamespace(), store=None, ccmgr=None, codex=None, credential=""), op


def _target(op: Operator, sid: str) -> Path:
    return Path(op.home_dir).parent / "state" / "ssh" / "targets" / f"{sid}.json"


def test_bind_ssh_target_writes_host_and_cwd(tmp_path: Path) -> None:
    runner, op = _runner_with_home(tmp_path)
    runner._bind_ssh_target(op, "s1", "web-1", "/srv/app", [])
    target = _target(op, "s1")
    assert json.loads(target.read_text()) == {"host": "web-1", "cwd": "/srv/app"}
    st = target.stat()
    assert oct(st.st_mode & 0o777) == "0o600" and (st.st_uid, st.st_gid) == (op.unix_uid, op.unix_gid)


@pytest.mark.parametrize("ssh", [None, {"host_id": "web-1", "dir": "/srv/app"}])
def test_turn_request_binds_target_only_for_ssh_projects(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                                                         ssh: dict | None) -> None:
    runner, op = _runner_with_home(tmp_path)
    monkeypatch.setattr(runner, "resolve_model", lambda *a: "m")
    monkeypatch.setattr("awb_node.session.operator_path.resolve_operator_path", lambda *a, **k: "/usr/bin")
    base = {"engine": "claude", "run_id": "r1", "builtin_tools": {"ssh": True, "docs": False}, "prompt": "p", "fresh_prompt": "p"}
    runner.build_turn_request(op, base, cwd=str(tmp_path), node_session_id="s", ssh=ssh)
    assert _target(op, "s").exists() == bool(ssh)


MACHINES = [{"host_id": "deploy@10.0.9.50", "host": "10.0.9.50", "port": 22, "user": "deploy", "auth": "password",
             "dir": "/srv/app", "secret": "pw", "label": "测试机"},
            {"host_id": "lab-02", "dir": "/srv/board", "label": ""}]


def test_project_machines_are_handed_to_this_session_only_and_dropped_at_the_end(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """项目里的 SSH 机器（ADR-0045）：存了凭证的写进这次会话的目标文件（600、归员工），默认连第一台；
    不进员工自己的 ~/.ssh；运行结束删掉。SSH 开关关着就什么都不写。"""
    runner, op = _runner_with_home(tmp_path)
    monkeypatch.setattr(runner, "resolve_model", lambda *a: "m")
    monkeypatch.setattr("awb_node.session.operator_path.resolve_operator_path", lambda *a, **k: "/usr/bin")
    base = {"engine": "claude", "run_id": "r1", "builtin_tools": {"ssh": True, "docs": False}, "prompt": "p",
            "fresh_prompt": "p", "ssh_machines": MACHINES}
    req = runner.build_turn_request(op, base, cwd=str(tmp_path), node_session_id="s", ssh=None)
    target = _target(op, "s")
    assert json.loads(target.read_text()) == {
        "host": "deploy@10.0.9.50", "cwd": "/srv/app",
        "hosts": [{"id": "deploy@10.0.9.50", "host": "10.0.9.50", "port": 22, "user": "deploy", "auth": "password",
                   "secret": "pw"}]}
    st = target.stat()
    assert oct(st.st_mode & 0o777) == "0o600" and (st.st_uid, st.st_gid) == (op.unix_uid, op.unix_gid)
    assert not (Path(op.home_dir) / ".ssh" / "hosts.json").exists()
    assert "## Project Machines" in req.brief and "`deploy@10.0.9.50` (测试机), usual directory `/srv/app`" in req.brief
    assert "pw" not in req.brief
    runner.drop_ssh_target(op, "s")
    assert not target.exists()
    runner.drop_ssh_target(op, "s")  # 没有也不报错

    # SVN 项目：默认目标是员工自己的工作副本，项目机器照样带上
    runner.build_turn_request(op, base, cwd=str(tmp_path), node_session_id="s2",
                              ssh={"host_id": "etx", "dir": "/home/eve/beatrice/tp-x"})
    data = json.loads(_target(op, "s2").read_text())
    assert (data["host"], data["cwd"], [h["id"] for h in data["hosts"]]) == ("etx", "/home/eve/beatrice/tp-x",
                                                                            ["deploy@10.0.9.50"])

    off = {**base, "builtin_tools": {"ssh": False, "docs": False}}
    req = runner.build_turn_request(op, off, cwd=str(tmp_path), node_session_id="s3", ssh=None)
    assert not _target(op, "s3").exists() and "Project Machines" not in req.brief
