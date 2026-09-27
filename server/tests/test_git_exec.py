"""git_exec allowlist / cwd / env guards.

Spawn itself needs root + bwrap, so the actual process launch is covered by the
container smoke (see docs/ops/部署手册-生产-Node.md); here we pin the argv allowlist,
the cwd containment and the operator-identity env that the launch depends on.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from awb_node.git.git_exec import (
    GitExecError,
    build_git_env,
    is_write_command,
    resolve_exec_cwd,
    run_git_exec,
    validate_argv,
)


def test_read_commands_pass() -> None:
    assert validate_argv(["status", "--porcelain=v2"])[0] == "status"
    assert validate_argv(["rev-parse", "--show-toplevel"])[0] == "rev-parse"
    assert not is_write_command(validate_argv(["ls-remote", "--symref", "origin", "HEAD"]))
    assert not is_write_command(validate_argv(["diff", "--cached"]))


def test_write_commands_pass_and_are_marked() -> None:
    assert is_write_command(validate_argv(["commit", "-F", "-"]))
    assert is_write_command(validate_argv(["push", "--porcelain", "origin", "HEAD"]))
    assert is_write_command(
        validate_argv(["fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"])
    )
    assert is_write_command(validate_argv(["apply", "--cached", "-"]))
    assert is_write_command(validate_argv(["switch", "--no-guess", "--", "main"]))
    assert is_write_command(validate_argv(["switch", "--no-guess", "-c", "feat/x"]))


@pytest.mark.parametrize(
    "argv",
    [
        ["clone", "https://example.com/x.git"],
        ["daemon"],
        ["-c", "core.pager=sh", "status"],
        ["checkout", "main"],
        ["switch", "--detach", "main"],
        ["switch", "-c", "feat/x"],
        ["switch", "--no-guess", "--orphan", "x"],
        ["switch", "--no-guess", "--", "main", "--"],
        ["switch", "--no-guess", "-c"],
    ],
)
def test_denied_subcommands(argv: list[str]) -> None:
    with pytest.raises(GitExecError) as e:
        validate_argv(argv)
    assert e.value.code == "git_exec_command_denied"


@pytest.mark.parametrize(
    "argv",
    [
        ["diff", "--ext-diff"],
        ["diff", "--textconv"],
        ["log", "--output=/etc/passwd"],
        ["push", "--receive-pack=/bin/sh", "origin", "HEAD"],
        ["fetch", "--upload-pack=/bin/sh", "origin"],
        ["ls-files", "--exec=/bin/sh"],
    ],
)
def test_denied_options(argv: list[str]) -> None:
    with pytest.raises(GitExecError) as e:
        validate_argv(argv)
    assert e.value.code == "git_exec_option_denied"


def test_config_is_read_only() -> None:
    assert validate_argv(["config", "--get", "remote.origin.url"])
    with pytest.raises(GitExecError):
        validate_argv(["config", "user.email", "x@example.com"])


@pytest.mark.parametrize(
    "argv",
    [[], "status", ["status", 1], ["status", "a\x00b"], [""] * 300],
)
def test_bad_argv_shapes(argv: object) -> None:
    with pytest.raises(GitExecError):
        validate_argv(argv)


def test_resolve_exec_cwd_stays_inside_workspace(tmp_path: Path) -> None:
    ws = tmp_path / "personal" / "workspaces" / "proj"
    (ws / ".cindy-worktrees" / "feature").mkdir(parents=True)
    personal = tmp_path / "personal"

    assert resolve_exec_cwd(ws, "", personal) == ws.resolve()
    assert resolve_exec_cwd(ws, ".", personal) == ws.resolve()
    assert resolve_exec_cwd(ws, ".cindy-worktrees/feature", personal).name == "feature"

    for bad in ("..", "../..", "/etc"):
        with pytest.raises(Exception):
            resolve_exec_cwd(ws, bad, personal)


@pytest.mark.skipif(os.name == "nt", reason="operator_identity requires POSIX")
def test_git_env_has_operator_home_and_no_agent_creds(tmp_path: Path) -> None:
    from awb_common.config import Settings
    from awb_common.store.types import Operator

    home = tmp_path / "home"
    home.mkdir()
    settings = Settings()
    op = Operator(
        id="op1",
        name="op1",
        display_name="op1",
        personal_root=str(tmp_path),
        created_at="2026-08-22T00:00:00Z",
        unix_user="awb_op1",
        unix_uid=10001,
        unix_gid=10001,
        home_dir=str(home),
    )
    env = build_git_env(settings, op)

    assert env["HOME"].endswith(("home", "op1"))
    assert env["GIT_TERMINAL_PROMPT"] == "0"
    assert env["GIT_ASKPASS"] == ""
    assert "BatchMode=yes" in env["GIT_SSH_COMMAND"]
    # 撤销 / 重新应用回放的是原始字节, autocrlf 必须压住; argv 只收子命令,
    # 桌面没法用 `-c` 传,只能靠这里。
    overrides = {
        env[f"GIT_CONFIG_KEY_{i}"]: env[f"GIT_CONFIG_VALUE_{i}"]
        for i in range(int(env["GIT_CONFIG_COUNT"]))
    }
    assert overrides["core.autocrlf"] == "false"
    assert overrides["core.safecrlf"] == "false"
    assert overrides["safe.directory"] == "*"
    assert not any(k.startswith(("ANTHROPIC_", "CLAUDE_")) for k in env)


def test_run_git_exec_rejects_denied_argv_before_spawn(tmp_path: Path) -> None:
    from awb_common.config import Settings
    from awb_common.store.types import Operator

    op = Operator(
        id="op1",
        name="op1",
        display_name="op1",
        personal_root=str(tmp_path),
        created_at="2026-08-22T00:00:00Z",
        unix_user="awb_op1",
        unix_uid=10001,
        unix_gid=10001,
        home_dir=str(tmp_path / "home"),
    )
    ws = tmp_path / "workspaces" / "proj"
    ws.mkdir(parents=True)
    with pytest.raises(GitExecError):
        run_git_exec(Settings(), op, ws, argv=["clone", "x"])


def test_run_git_exec_disables_new_session(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_common.config import Settings
    from awb_common.store.types import Operator
    import awb_node.git.git_exec as git_exec_mod

    class _Proc:
        returncode = 0

        def communicate(self, input=None, timeout=None):
            return b"", b""

    seen: dict[str, object] = {}

    def _fake_spawn(*_a, **kwargs):
        seen.update(kwargs)
        return _Proc()

    monkeypatch.setattr(git_exec_mod, "build_git_env", lambda *_a, **_k: {"HOME": str(tmp_path)})
    monkeypatch.setattr(git_exec_mod, "spawn_as_operator", _fake_spawn)
    op = Operator(
        id="op1",
        name="op1",
        display_name="op1",
        personal_root=str(tmp_path),
        created_at="2026-08-22T00:00:00Z",
        unix_user="awb_op1",
        unix_uid=10001,
        unix_gid=10001,
        home_dir=str(tmp_path / "home"),
    )
    ws = tmp_path / "workspaces" / "proj"
    ws.mkdir(parents=True)
    run_git_exec(Settings(), op, ws, argv=["status"])
    assert seen.get("new_session") is False


def test_run_git_exec_batch_one_sandbox(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_common.config import Settings
    from awb_common.store.types import Operator
    import awb_node.git.git_exec as git_exec_mod
    import json

    spawns: list[list[str]] = []

    class _Proc:
        returncode = 0

        def communicate(self, input=None, timeout=None):
            payload = json.loads((input or b"{}").decode("utf-8"))
            rows = [
                {
                    "exitCode": 0,
                    "stdoutBase64": "",
                    "stderr": "",
                    "truncated": False,
                    "timedOut": False,
                    "elapsedMs": 1,
                    "cwd": cmd["cwd"],
                }
                for cmd in payload["commands"]
            ]
            return json.dumps({"results": rows}).encode("utf-8"), b""

    def _fake_spawn(_settings, _op, cmd, **kwargs):
        spawns.append(list(cmd))
        return _Proc()

    monkeypatch.setattr(git_exec_mod, "build_git_env", lambda *_a, **_k: {"HOME": str(tmp_path)})
    monkeypatch.setattr(git_exec_mod, "spawn_as_operator", _fake_spawn)
    op = Operator(
        id="op1",
        name="op1",
        display_name="op1",
        personal_root=str(tmp_path),
        created_at="2026-08-22T00:00:00Z",
        unix_user="awb_op1",
        unix_uid=10001,
        unix_gid=10001,
        home_dir=str(tmp_path / "home"),
    )
    ws = tmp_path / "workspaces" / "proj"
    ws.mkdir(parents=True)
    result = run_git_exec(
        Settings(),
        op,
        ws,
        commands=[{"argv": ["status"]}, {"argv": ["diff", "--numstat"]}],
    )
    assert len(spawns) == 1
    assert spawns[0][0].endswith("python") or "python" in spawns[0][0]
    assert spawns[0][1] == "-c"
    assert len(result["results"]) == 2
    assert all(row["exitCode"] == 0 for row in result["results"])


def test_run_git_exec_batch_rejects_denied_before_spawn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from awb_common.config import Settings
    from awb_common.store.types import Operator
    import awb_node.git.git_exec as git_exec_mod

    monkeypatch.setattr(
        git_exec_mod,
        "spawn_as_operator",
        lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("must not spawn")),
    )
    op = Operator(
        id="op1",
        name="op1",
        display_name="op1",
        personal_root=str(tmp_path),
        created_at="2026-08-22T00:00:00Z",
        unix_user="awb_op1",
        unix_uid=10001,
        unix_gid=10001,
        home_dir=str(tmp_path / "home"),
    )
    ws = tmp_path / "workspaces" / "proj"
    ws.mkdir(parents=True)
    with pytest.raises(GitExecError) as e:
        run_git_exec(
            Settings(),
            op,
            ws,
            commands=[{"argv": ["status"]}, {"argv": ["clone", "x"]}],
        )
    assert e.value.code == "git_exec_command_denied"
