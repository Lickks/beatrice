"""控制面调过来的目标完成条件检查（``team_goal_check``）。

参数里的 ``user_id`` 是员工的控制面 ``users.id``。命令一律以这个员工的 operator 身份、
在它的沙箱里跑（``workspace_exec.run_workspace_command``，降权失败即报错，不退回 root）：

- ``git``：员工自己那份项目仓库（``<工位>/repo``，没有就 clone）fetch 后，在
  ``<personal_root>/workspaces/.goal-checks/<随机>`` 建临时 detached worktree 里跑，跑完删
- ``ssh``：经员工自己的 SSH helper 在远程机执行 ``cd <dir> && <command>``
- ``dir``：员工工位里的项目目录原地跑

返回 ``{exit_code, output(末尾最多 16KB, stdout+stderr), timed_out, ref}``；准备阶段失败抛 ``NodeOpsError``。
"""

from __future__ import annotations

import logging
import shlex
import shutil
import secrets
from pathlib import Path
from typing import Any, Callable

from awb_common.node_ops import NodeOpsError
from awb_common.ownership import chown_path_to_operator
from awb_node.team import repos

log = logging.getLogger(__name__)

OUTPUT_TAIL_BYTES = 16 * 1024
MAX_TIMEOUT_SECONDS = 3600
CHECKS_DIR = ".goal-checks"
KINDS = ("git", "ssh", "dir")


def _text(params: dict[str, Any], key: str) -> str:
    return str(params.get(key) or "").strip()


def _timeout(params: dict[str, Any]) -> int:
    value = params.get("timeout_seconds")
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_TIMEOUT_SECONDS:
        raise NodeOpsError(f"timeout_seconds must be an integer in 1..{MAX_TIMEOUT_SECONDS}", "bad_params")
    return value


def _result(exit_code: int | None, output: str, timed_out: bool, ref: str) -> dict[str, Any]:
    return {"exit_code": None if timed_out else exit_code, "output": output, "timed_out": timed_out, "ref": ref}


def admin_handlers(node_ops: Any) -> dict[str, Callable[[dict[str, Any]], Any]]:
    settings = node_ops.settings

    def run_in(op: Any, root: Path, command: str, timeout: int) -> tuple[int, str, bool]:
        from awb_node.workspace.workspace_exec import run_workspace_command

        out = run_workspace_command(settings, op, root, command, timeout=float(timeout), tail_bytes=OUTPUT_TAIL_BYTES)
        if out.get("spawnError"):
            raise NodeOpsError(str(out["spawnError"]), "team_goal_check_spawn_failed")
        return int(out["exitCode"]), str(out["stdout"]), bool(out["timedOut"])

    def workspace_dir(op: Any, params: dict[str, Any]) -> Path:
        name = _text(params, "workspace")
        if not repos.WORKSPACE_RE.match(name):
            raise NodeOpsError(f"invalid workspace name: {name!r}", "bad_params")
        ws = node_ops.store.get_workspace(op, name)
        if ws is None:
            raise NodeOpsError(f"workspace {name} does not exist on this node", "team_goal_check_workspace_missing")
        try:
            return repos._inside(Path(ws.path), repos._workspaces_root(op))  # noqa: SLF001
        except repos.RepoError as e:
            raise NodeOpsError(e.message, e.code) from e

    def check_dir(op: Any, params: dict[str, Any], command: str, timeout: int) -> dict[str, Any]:
        root = workspace_dir(op, params)
        if not root.is_dir():
            raise NodeOpsError(f"workspace {root.name} is not prepared yet", "team_goal_check_workspace_missing")
        code, output, timed_out = run_in(op, root, command, timeout)
        return _result(code, output, timed_out, "dir")

    def check_git(op: Any, params: dict[str, Any], command: str, timeout: int) -> dict[str, Any]:
        git_url = _text(params, "git_url")
        ref = _text(params, "ref") or None
        try:
            info = repos.prepare_project_workspace(
                settings, node_ops.store, op, workspace=_text(params, "workspace"), source="git",
                git_url=git_url, ref=ref, env={str(k): str(v) for k, v in (params.get("env") or {}).items()},
                gitlab_hosts=[str(h) for h in params["gitlab_hosts"]],
            )
            repo = Path(info["path"])
            if not info["base_ref"]:
                raise repos.RepoError("repository has no commit to check", "team_repo_empty")
            sha = repos._git(settings, op, repo, "rev-parse", "--verify", f"{info['base_ref']}^{{commit}}")[1].strip()  # noqa: SLF001
            root = repos._workspaces_root(op) / CHECKS_DIR  # noqa: SLF001
            if root.is_symlink():
                raise repos.RepoError(f"refusing symlink: {root}", "fs_path_escape")
            root.mkdir(exist_ok=True)
            # 节点是 root：显式收归 operator，下面 git（operator 身份）才建得了 worktree
            chown_path_to_operator(root, uid=op.unix_uid, gid=op.unix_gid, mode=0o700)
            tree = root / secrets.token_hex(8)
            repos._git(settings, op, repo, "worktree", "add", "--detach", str(tree), sha)  # noqa: SLF001
        except repos.RepoError as e:
            raise NodeOpsError(e.message, e.code) from e
        try:
            code, output, timed_out = run_in(op, tree, command, timeout)
        finally:
            repos._git(settings, op, repo, "worktree", "remove", "--force", str(tree), check=False)  # noqa: SLF001
            repos._git(settings, op, repo, "worktree", "prune", check=False)  # noqa: SLF001
            if tree.exists() and not tree.is_symlink():
                shutil.rmtree(tree, ignore_errors=True)
        return _result(code, output, timed_out, sha)

    def check_ssh(op: Any, params: dict[str, Any], command: str, timeout: int) -> dict[str, Any]:
        from awb_node.team.employee_ops import node_router
        from awb_node.tools.sshhelper import SshHelperError

        host = _text(params, "host_id")
        if not host:
            raise NodeOpsError("host_id required", "bad_params")
        remote_dir = _text(params, "dir")
        line = f"cd {shlex.quote(remote_dir)} && {command}" if remote_dir else command
        try:
            data = node_router(node_ops).ssh_helper.call(op, "exec", {"host": host, "command": line}, timeout=float(timeout))
        except SshHelperError as e:
            if e.code in ("exec_timeout", "ssh_helper_timeout"):
                return _result(None, "", True, f"ssh:{host}")
            raise NodeOpsError(e.message, e.code) from e
        data = data if isinstance(data, dict) else {}
        output = f"{data.get('stdout') or ''}{data.get('stderr') or ''}".encode()[-OUTPUT_TAIL_BYTES:].decode("utf-8", "replace")
        exit_code = data.get("exitCode")
        return _result(exit_code if isinstance(exit_code, int) else None, output, False, f"ssh:{host}")

    runners = {"git": check_git, "ssh": check_ssh, "dir": check_dir}

    def team_goal_check(params: dict[str, Any]) -> dict[str, Any]:
        if not _text(params, "user_id"):
            raise NodeOpsError("user_id required", "bad_params")
        kind = _text(params, "kind")
        if kind not in KINDS:
            raise NodeOpsError(f"kind must be one of {KINDS}", "bad_params")
        command = str(params.get("command") or "")
        if not command.strip():
            raise NodeOpsError("command required", "bad_params")
        timeout = _timeout(params)
        return runners[kind](node_ops._operator({"user_id": params["user_id"]}), params, command, timeout)  # noqa: SLF001

    return {"team_goal_check": team_goal_check}
