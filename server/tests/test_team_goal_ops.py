"""目标完成条件检查 ``team_goal_check``（节点侧）。

真实路径里命令经 spawn_as_operator（root + bwrap）；这里把 ``repos.run_git`` 和
``workspace_exec.spawn_as_operator`` 换成直接起进程，其余（worktree 布局、属主、输出尾部、超时、SSH 命令拼装）走真代码。
"""

from __future__ import annotations

import os
import stat
import subprocess
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from awb_common.config import Settings
from awb_common.isolation import IsolationError
from awb_common.node_ops import NodeOpsError
from awb_common.store.types import Operator, Workspace
from awb_node.team import ADMIN_MODULES, goal_ops, install_admin_handlers, repos
from awb_node.tools.sshhelper import SshHelperError, SshHelperHost
from awb_node.workspace import workspace_exec

GIT_ID = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@x"}


def sh(cwd: Path, *args: str) -> str:
    env = {"PATH": os.environ["PATH"], "HOME": str(cwd), "GIT_CONFIG_NOSYSTEM": "1", **GIT_ID}
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout.strip()


class FakeStore:
    def __init__(self) -> None:
        self.rows: dict[str, Workspace] = {}

    def get_workspace(self, op: Operator, name: str) -> Workspace | None:
        return self.rows.get(name)

    def create_workspace(self, op: Operator, name: str) -> Workspace:
        path = Path(op.personal_root) / "workspaces" / name
        path.mkdir(parents=True)
        self.rows[name] = Workspace(f"ws_{name}", op.id, name, str(path), "t")
        return self.rows[name]


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    def fake_run_git(settings, operator, args, *, cwd, config, timeout):  # noqa: ANN001
        e = repos.with_git_config({"PATH": os.environ["PATH"], "HOME": str(tmp_path), "GIT_CONFIG_NOSYSTEM": "1",
                                   **GIT_ID}, config)
        p = subprocess.run(["git", *args], cwd=cwd, env=e, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr

    spawned: list[dict[str, Any]] = []

    def fake_spawn(settings, op, argv, *, cwd, env, **kw):  # noqa: ANN001
        spawned.append({"argv": argv, "cwd": Path(cwd), "env": env, **kw})
        return subprocess.Popen(argv, cwd=cwd, env={"PATH": os.environ["PATH"]}, stdin=kw["stdin"],
                                stdout=kw["stdout"], stderr=kw["stderr"])

    monkeypatch.setattr(repos, "run_git", fake_run_git)
    monkeypatch.setattr(workspace_exec, "spawn_as_operator", fake_spawn)
    monkeypatch.setattr(workspace_exec, "resolve_operator_path", lambda *a, **k: os.environ["PATH"])
    monkeypatch.setattr(workspace_exec, "discover_term_hide_paths", lambda op: [])
    monkeypatch.setattr(workspace_exec, "operator_identity",
                        lambda op, settings: SimpleNamespace(unix_user="u", home_dir=Path(op.personal_root) / "home"))

    src = tmp_path / "src"
    src.mkdir()
    sh(src, "init", "-q", "-b", "main")
    (src / "a.txt").write_text("one\n")
    sh(src, "add", "-A")
    sh(src, "commit", "-q", "-m", "init")
    sh(src, "checkout", "-q", "-b", "dev")
    (src / "a.txt").write_text("dev\n")
    sh(src, "commit", "-qam", "dev")
    sh(src, "checkout", "-q", "main")
    bare = tmp_path / "src.git"
    sh(tmp_path, "clone", "-q", "--bare", str(src), str(bare))

    root = tmp_path / "op1"
    (root / "workspaces").mkdir(parents=True)
    (root / "home").mkdir()
    op = Operator(id="op1", name="user_emp", display_name="Emp", personal_root=str(root), created_at="t",
                  unix_uid=os.getuid(), unix_gid=os.getgid())
    store = FakeStore()

    def resolve(params: dict[str, Any]) -> Operator:
        if params["user_id"] != "user_emp":
            raise NodeOpsError("user not found", "not_found")
        return op

    node_ops = SimpleNamespace(store=store, ccmgr=None, codex=None, settings=Settings(data_dir=tmp_path / "data"),
                               _operator=resolve, extra_handlers={})
    install_admin_handlers(node_ops)
    return SimpleNamespace(tmp=tmp_path, src=src, bare=bare, op=op, store=store, spawned=spawned, node_ops=node_ops,
                           check=node_ops.extra_handlers["team_goal_check"])


def call(e: SimpleNamespace, **kw: Any) -> dict[str, Any]:
    return e.check({"user_id": "user_emp", "command": "true", "timeout_seconds": 20, **kw})


def err_code(e: SimpleNamespace, **kw: Any) -> str:
    with pytest.raises(NodeOpsError) as info:
        call(e, **kw)
    return info.value.code


def test_installed() -> None:
    assert "goal_ops" in ADMIN_MODULES


def test_params_are_validated(env: SimpleNamespace) -> None:
    assert err_code(env, kind="nope") == "bad_params"
    assert err_code(env, kind="dir", command="  ") == "bad_params"
    for bad in (0, 3601, "5", True, None):
        assert err_code(env, kind="dir", workspace="tp-a-b", timeout_seconds=bad) == "bad_params"
    assert err_code(env, kind="dir", workspace="Bad/Name") == "bad_params"
    assert err_code(env, kind="dir", workspace="tp-a-b") == "team_goal_check_workspace_missing"
    assert err_code(env, kind="ssh") == "bad_params"
    with pytest.raises(NodeOpsError) as info:
        env.check({"kind": "dir", "command": "true", "timeout_seconds": 5})
    assert info.value.code == "bad_params"
    with pytest.raises(NodeOpsError) as info:
        env.check({"user_id": "ghost", "kind": "dir", "command": "true", "timeout_seconds": 5, "workspace": "tp-a-b"})
    assert info.value.code == "not_found"


def test_dir_runs_in_workspace_with_merged_output(env: SimpleNamespace) -> None:
    ws = env.store.create_workspace(env.op, "tp-a-b")
    r = call(env, kind="dir", workspace="tp-a-b", command="echo out; echo err >&2; pwd; exit 3")
    assert r["exit_code"] == 3 and not r["timed_out"] and r["ref"] == "dir"
    assert r["output"].split() == ["out", "err", str(Path(ws.path).resolve())]
    assert env.spawned[0]["cwd"] == Path(ws.path).resolve() and env.spawned[0]["new_session"] is False
    assert env.spawned[0]["include_agent_tools"] is False


def test_output_keeps_the_tail_and_timeout_is_per_call(env: SimpleNamespace) -> None:
    env.store.create_workspace(env.op, "tp-a-b")
    r = call(env, kind="dir", workspace="tp-a-b", command="head -c 100000 /dev/zero | tr '\\0' x; echo; echo THE-END")
    assert r["exit_code"] == 0 and len(r["output"].encode()) <= goal_ops.OUTPUT_TAIL_BYTES
    assert r["output"].rstrip().endswith("THE-END")

    r = call(env, kind="dir", workspace="tp-a-b", command="echo started; sleep 30", timeout_seconds=1)
    assert r["timed_out"] is True and r["exit_code"] is None


def test_sandbox_failure_is_fail_closed(env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    env.store.create_workspace(env.op, "tp-a-b")

    def refuse(*a: Any, **k: Any) -> None:
        raise IsolationError("cannot drop privileges", "isolation_failed")

    monkeypatch.setattr(workspace_exec, "spawn_as_operator", refuse)
    assert err_code(env, kind="dir", workspace="tp-a-b") == "team_goal_check_spawn_failed"


def test_git_checks_out_a_throwaway_detached_worktree(env: SimpleNamespace) -> None:
    r = call(env, kind="git", gitlab_hosts=[], workspace="tp-a-b", git_url=str(env.bare), ref="dev",
             command="cat a.txt; git rev-parse HEAD; git symbolic-ref -q HEAD || echo detached; pwd")
    repo = Path(env.op.personal_root).resolve() / "workspaces" / "tp-a-b" / "repo"
    dev_sha = sh(env.src, "rev-parse", "dev")
    out = r["output"].split()
    assert r["exit_code"] == 0 and r["ref"] == dev_sha and out[:3] == ["dev", dev_sha, "detached"]
    tree = Path(out[3])
    checks = Path(env.op.personal_root).resolve() / "workspaces" / ".goal-checks"
    assert tree.parent == checks
    assert not tree.exists() and "goal-checks" not in sh(repo, "worktree", "list")
    # 属主 / 权限显式设成 operator 的（节点是 root 写入，operator 要能读写）
    st = checks.stat()
    assert (st.st_uid, st.st_gid) == (env.op.unix_uid, env.op.unix_gid) and stat.S_IMODE(st.st_mode) == 0o700
    assert os.access(checks, os.R_OK | os.W_OK | os.X_OK)

    # 不给 ref：远端默认分支；命令失败也清理 worktree
    r = call(env, kind="git", gitlab_hosts=[], workspace="tp-a-b", git_url=str(env.bare), command="cat a.txt; exit 1")
    assert r["exit_code"] == 1 and r["output"] == "one\n" and r["ref"] == sh(env.src, "rev-parse", "main")
    assert not any(checks.iterdir())


def test_git_new_commits_are_fetched_and_preparation_errors_are_node_errors(env: SimpleNamespace) -> None:
    call(env, kind="git", gitlab_hosts=[], workspace="tp-a-b", git_url=str(env.bare))
    (env.src / "b.txt").write_text("two\n")
    sh(env.src, "add", "-A")
    sh(env.src, "commit", "-q", "-m", "second")
    sh(env.src, "push", "-q", str(env.bare), "main")
    r = call(env, kind="git", gitlab_hosts=[], workspace="tp-a-b", git_url=str(env.bare), command="cat b.txt")
    assert r["output"] == "two\n" and r["ref"] == sh(env.src, "rev-parse", "main")

    assert err_code(env, kind="git", gitlab_hosts=[], workspace="tp-a-b", git_url=str(env.bare), ref="nope") == "team_repo_ref_not_found"
    assert err_code(env, kind="git", gitlab_hosts=[], workspace="tp-x-y", git_url=str(env.tmp / "missing.git")) == "team_repo_git_failed"
    assert err_code(env, kind="git", gitlab_hosts=[], workspace="tp-a-b", git_url="--upload-pack=x") == "bad_params"


def test_ssh_runs_through_the_employee_helper(env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, str, dict[str, Any], float | None]] = []
    reply: dict[str, Any] = {"stdout": "ok\n", "stderr": "warn\n", "exitCode": 2, "truncated": False}

    def fake_call(self, op, method, args=None, *, timeout=None):  # noqa: ANN001
        calls.append((op.name, method, args or {}, timeout))
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(SshHelperHost, "call", fake_call)
    r = call(env, kind="ssh", host_id="web-1", dir="/srv/my app", command="make test", timeout_seconds=90)
    assert r == {"exit_code": 2, "output": "ok\nwarn\n", "timed_out": False, "ref": "ssh:web-1"}
    assert calls == [("user_emp", "exec", {"host": "web-1", "command": "cd '/srv/my app' && make test"}, 90.0)]

    call(env, kind="ssh", host_id="web-1", command="uptime")
    assert calls[-1][2]["command"] == "uptime"

    reply = SshHelperError("command exceeded 1000ms", "exec_timeout")  # type: ignore[assignment]
    r = call(env, kind="ssh", host_id="web-1", command="sleep 9")
    assert r["timed_out"] is True and r["exit_code"] is None and r["ref"] == "ssh:web-1"

    reply = SshHelperError('host "gone" is not configured', "ssh_connect_failed")  # type: ignore[assignment]
    assert err_code(env, kind="ssh", host_id="gone") == "ssh_connect_failed"
