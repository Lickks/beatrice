from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_node.session import runtime_scope
from awb_node.session.codex_host import CodexHost


def test_runtime_key_scopes_employee_project_subject_and_workspace(tmp_path):
    cwd = tmp_path / "operator" / "workspaces" / "repo"
    cwd.mkdir(parents=True)
    settings = SimpleNamespace(data_dir=tmp_path)
    operator = SimpleNamespace(id="employee", name="user", personal_root=str(cwd.parents[1]))
    payload = {"issue_id": "issue", "run_id": "run-1", "workspace": {"project_id": "project"}}
    scope = runtime_scope.TeamRuntimeScope.for_run(settings, operator, payload, cwd)
    assert scope == runtime_scope.TeamRuntimeScope.for_run(settings, operator, {**payload, "run_id": "run-2"}, cwd)

    paths = {scope.root}
    for additional in ({"issue_id": "other"}, {"chat_id": "issue"},
                       {"workspace": {"project_id": "other"}}):
        paths.add(runtime_scope.TeamRuntimeScope.for_run(settings, operator, {**payload, **additional}, cwd).root)
    paths.add(runtime_scope.TeamRuntimeScope.for_run(settings,
                    SimpleNamespace(id="other-employee", name="other", personal_root=operator.personal_root), payload, cwd).root)
    assert len(paths) == 5
    moved = tmp_path / "replacement" / "workspaces" / "repo"
    moved.mkdir(parents=True)
    reprovisioned = SimpleNamespace(id="new-employee-id", name="user", personal_root=str(moved.parents[1]))
    assert runtime_scope.TeamRuntimeScope.for_run(settings, reprovisioned, payload, moved).key == scope.key

    sibling = cwd.with_name("other-repo")
    sibling.mkdir()
    assert runtime_scope.TeamRuntimeScope.for_run(settings, operator, payload, sibling).root not in paths
    alias = cwd.with_name("alias")
    alias.symlink_to(cwd, target_is_directory=True)
    with pytest.raises(ValueError, match="canonical"):
        runtime_scope.TeamRuntimeScope.for_run(settings, operator, payload, alias)


def test_codex_control_socket_alias_fits_linux_unix_address():
    key = runtime_scope.scope_key("1" * 64)
    address = Path("/tmp") / f"awb-codex-{key}" / ("2" * 64)
    assert len(bytes(address)) < 108


def test_idle_lease_reaps_only_after_last_user_and_cancels_when_reused(monkeypatch):
    timers = []

    class Timer:
        def __init__(self, delay, callback):
            assert delay == runtime_scope.IDLE_SECONDS
            self.callback = callback
            timers.append(self)

        def cancel(self):
            pass

        def start(self):
            pass

    monkeypatch.setattr(runtime_scope.threading, "Timer", Timer)
    leases = runtime_scope.ScopedDaemonLeases()
    stopped = []
    leases.acquire("task")
    leases.acquire("task")
    leases.release("task", stopped.append)
    assert not timers
    leases.release("task", stopped.append)
    leases.acquire("task")
    timers[0].callback()
    assert stopped == []
    leases.release("task", stopped.append)
    timers[1].callback()
    assert stopped == ["task"]


def test_codex_quota_covers_scoped_daemons_for_real_operator(monkeypatch):
    host = CodexHost(SimpleNamespace())
    operator = SimpleNamespace(id="employee")
    host._op_refs.update({"employee": operator, "scoped": operator,
                          "other": SimpleNamespace(id="other")})
    stopped = []
    monkeypatch.setattr(host, "_quota_stop_daemon", lambda key, _message, _reset: stopped.append(key) or 1)
    assert host.quota_stop("employee", "quota", 123) == 2
    assert stopped == ["employee", "scoped"]



def test_runtime_mount_identity_detects_replaced_workspace_and_memory(tmp_path):
    cwd = tmp_path / "work"
    root = tmp_path / "scope"
    memory = tmp_path / "memory"
    git = tmp_path / "git"
    for directory in (cwd, root, memory, git):
        directory.mkdir()
    scope = runtime_scope.TeamRuntimeScope(
        root, cwd, "task", (str(memory), str(root / "memory")), git_objects=git
    )
    identity = scope.mount_identity()
    assert identity == scope.mount_identity()
    cwd.rename(tmp_path / "old-work")
    cwd.mkdir()
    after_workspace = scope.mount_identity()
    assert identity != after_workspace
    memory.rename(tmp_path / "old-memory")
    memory.mkdir()
    assert scope.mount_identity() != after_workspace
    git.rmdir()
    git.symlink_to(root, target_is_directory=True)
    with pytest.raises(ValueError, match="not a directory"):
        scope.mount_identity()
