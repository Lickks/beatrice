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
    cp = SimpleNamespace(post=lambda path, body, **kw: posts.append((path, body)))
    real = TeamRunner.changed_files

    runner = SimpleNamespace(
        cp=cp, settings=None, ccmgr=None, codex=None, gc=SimpleNamespace(enter=lambda op, p: None, leave=lambda *a: None),
        operator_for=lambda payload: work.op,
        prepare_workspace=lambda op, payload: {"cwd": str(work.clone), "workspace": "ws", "branch": branch,
                                               "repo": str(work.clone), "base_ref": "origin/HEAD"},
        create_session=lambda *a: "nsid", ensure_quota=lambda op: None,
        build_turn_request=lambda *a, **k: SimpleNamespace(env={}), mark_quota_stop=lambda *a: False,
        record_usage=lambda *a: None, commit_leftovers=lambda *a, **k: None,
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
    run = RunExecution(runner, {"run_id": "r1", "engine": "claude", "employee": {"user_id": "u"}})
    run.run()
    return posts


def test_complete_and_fail_reports_carry_changed_files(work: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    (work.clone / "x.txt").write_text("x\n")
    sh(work.clone, "add", "-A")
    sh(work.clone, "commit", "-q", "-m", "x")

    path, body = _execution(work, monkeypatch, TurnResult(output="done"), branch="agent/e/t1")[-1]
    assert path == "/node/v1/runs/r1/complete" and body["changed_files"] == ["x.txt"]

    path, body = _execution(work, monkeypatch, EngineError("boom"), branch="agent/e/t1")[-1]
    assert path == "/node/v1/runs/r1/fail" and body["changed_files"] == ["x.txt"]

    # 不是 git 工位（没有任务分支）不带字段
    _, body = _execution(work, monkeypatch, TurnResult(output="done"), branch=None)[-1]
    assert "changed_files" not in body


def _runner_with_home(tmp_path: Path) -> tuple[TeamRunner, Operator]:
    root = tmp_path / "op"
    (root / "home").mkdir(parents=True)
    op = Operator(id="op1", name="emp", display_name="Emp", personal_root=str(root), created_at="t",
                  unix_uid=os.getuid(), unix_gid=os.getgid(), home_dir=str(root / "home"))
    return TeamRunner(resources=lambda: None, settings=SimpleNamespace(), store=None, ccmgr=None, codex=None, credential=""), op


def _target(op: Operator, sid: str) -> Path:
    return Path(op.home_dir).parent / "state" / "ssh" / "targets" / f"{sid}.json"


def test_bind_ssh_target_writes_allowed_hosts(tmp_path: Path) -> None:
    runner, op = _runner_with_home(tmp_path)
    runner._bind_ssh_target(op, "s1", "web-1", "/srv/app")
    assert json.loads(_target(op, "s1").read_text()) == {"host": "web-1", "cwd": "/srv/app"}

    runner._bind_ssh_target(op, "s2", "web-1", "/srv/app", ["web-1", "db"])
    assert json.loads(_target(op, "s2").read_text()) == {"host": "web-1", "cwd": "/srv/app", "allowedHosts": ["web-1", "db"]}

    runner._bind_ssh_target(op, "s3", "", "", [])
    target = _target(op, "s3")
    assert json.loads(target.read_text()) == {"allowedHosts": []}
    st = target.stat()
    assert oct(st.st_mode & 0o777) == "0o600" and (st.st_uid, st.st_gid) == (op.unix_uid, op.unix_gid)


@pytest.mark.parametrize("ssh", [None, {"host_id": "web-1", "dir": "/srv/app"}])
def test_turn_request_binds_target_only_when_needed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ssh: dict | None) -> None:
    runner, op = _runner_with_home(tmp_path)
    monkeypatch.setattr(runner, "resolve_model", lambda *a: "m")
    monkeypatch.setattr("awb_node.session.operator_path.resolve_operator_path", lambda *a, **k: "/usr/bin")
    base = {"engine": "claude", "run_id": "r1", "builtin_tools": {"ssh": True, "docs": False}, "prompt": "p", "fresh_prompt": "p"}

    def build(sid: str, **extra: Any) -> None:
        runner.build_turn_request(op, {**base, **extra}, cwd=str(tmp_path), node_session_id=sid, ssh=ssh)

    build("none")
    assert (_target(op, "none").exists()) == bool(ssh)
    if ssh:
        assert "allowedHosts" not in json.loads(_target(op, "none").read_text())
    build("some", ssh_allowed_hosts=["a"])
    expected = {"allowedHosts": ["a"], **({"host": "web-1", "cwd": "/srv/app"} if ssh else {})}
    assert json.loads(_target(op, "some").read_text()) == expected
    build("empty", ssh_allowed_hosts=[])
    assert json.loads(_target(op, "empty").read_text())["allowedHosts"] == []
