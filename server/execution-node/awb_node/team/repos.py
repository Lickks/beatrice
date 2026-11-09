"""项目资源落到数字员工工位（第 3 项）：clone / fetch Git 仓库、解压上传的 zip、建空目录，
按任务开 worktree。

``git_exec`` 是桌面审查面板的通道，按设计不放行 ``clone``；这里是 Server 自己的 clone 入口，
argv 由本模块拼，不接受调用方传 git 参数。

布局（都在数字员工自己的 ``<personal_root>/workspaces/<工作区>/`` 下）::

    repo/                         Git 来源的主检出（clone 一次，之后 fetch）
    worktrees/<员工>/<任务>/       每个任务一条 agent/<员工>/<任务> 分支的 worktree
    <其余文件>                     upload / empty 来源直接用工作区根目录

worktree 不放进主检出里，主检出的 ``git status`` 不会冒出它们；也不用产品托管的
``.beatrice-worktrees/`` 与 ``beatrice/*``。

git 一律以 operator 身份经 ``spawn_as_operator`` 跑（与 ``git_exec`` 同一套隔离，失败即失败，
不退回 root）。凭据用数字员工自己的：``~/.ssh``（ssh URL）或运行环境里的 ``GITLAB_TOKEN``
（只对 GitLab 主机的 http(s) URL，见 ``auth_config``；经 ``GIT_CONFIG_*`` 环境变量注入 ``http.<url>.extraHeader``，
不进命令行、不写 ``.git/config``）。
"""

from __future__ import annotations

import base64
import logging
import os
import re
import shutil
import urllib.parse
import urllib.request
from contextlib import nullcontext
from pathlib import Path
from typing import Any, Callable, ContextManager, Iterable

from awb_common.config import Settings
from awb_common.ownership import chown_fd_to_operator, chown_path_to_operator, open_operator_dir, remove_operator_entry
from awb_common.store.types import Operator
from awb_node.workspace import fs as fsmod

WORKSPACE_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
#: 与控制面 projects.issue_branch 同口径（并发同任务时第 6 项可加后缀）
BRANCH_RE = re.compile(r"^agent/[a-z0-9-]{1,30}/[a-z0-9-]{1,64}$")
REPO_DIR = "repo"
WORKTREES_DIR = "worktrees"
CLONE_TIMEOUT = 600.0
GIT_TIMEOUT = 120.0
#: ext:: 等会执行外部程序的传输一律不许；file 只在 operator 沙箱里，读不到别人的树
ALLOWED_PROTOCOLS = "http:https:ssh:git:file"


class RepoError(Exception):
    def __init__(self, message: str, code: str = "team_repo_failed") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


# ---------------------------------------------------------------------------
# git 执行
# ---------------------------------------------------------------------------


def with_git_config(env: dict[str, str], pairs: Iterable[tuple[str, str]]) -> dict[str, str]:
    """在已有 ``GIT_CONFIG_COUNT`` 后面追加进程级 git 配置。"""
    out = dict(env)
    count = int(out.get("GIT_CONFIG_COUNT") or 0)
    for key, value in pairs:
        out[f"GIT_CONFIG_KEY_{count}"] = key
        out[f"GIT_CONFIG_VALUE_{count}"] = value
        count += 1
    out["GIT_CONFIG_COUNT"] = str(count)
    out["GIT_ALLOW_PROTOCOL"] = ALLOWED_PROTOCOLS
    return out


def _spawn_git(
    settings: Settings, operator: Operator, args: list[str], *, cwd: Path, config: list[tuple[str, str]], timeout: float
) -> tuple[int, str, str]:
    from awb_node.git.git_exec import MAX_STDOUT_BYTES_HARD, GitExecError, _spawn_operator, build_git_env

    env = with_git_config(build_git_env(settings, operator), config)
    try:
        # 工位用到的 git 命令输出都很小（rev-parse / status / ls-files），上限只防失控
        out, err, code, timed_out, _ = _spawn_operator(
            settings, operator, ["git", *args], cwd=cwd, env=env, stdin_bytes=b"", timeout=timeout,
            stdout_cap=MAX_STDOUT_BYTES_HARD,
        )
    except GitExecError as e:
        raise RepoError(e.message, e.code) from e
    if timed_out:
        raise RepoError(f"git {args[0]} timed out", "team_repo_timeout")
    return (code if code is not None else -1), out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


#: (settings, operator, args, *, cwd, config, timeout) -> (exit code, stdout, stderr)。
#: 单测替换成直接跑 git 的版本（spawn_as_operator 要 root + bwrap）。
run_git = _spawn_git


def _git(
    settings: Settings,
    operator: Operator,
    cwd: Path,
    *args: str,
    config: list[tuple[str, str]] | None = None,
    timeout: float = GIT_TIMEOUT,
    check: bool = True,
) -> tuple[int, str]:
    code, out, err = run_git(settings, operator, list(args), cwd=cwd, config=config or [], timeout=timeout)
    if check and code != 0:
        raise RepoError(err.strip()[-2000:] or f"git {args[0]} failed", "team_repo_git_failed")
    return code, out


def _host(url: str | None) -> str | None:
    if not url:
        return None
    return urllib.parse.urlsplit(url if "://" in url else f"https://{url}").hostname


def auth_config(git_url: str, env: dict[str, str], gitlab_hosts: list[str] | tuple[str, ...] = ()
                ) -> list[tuple[str, str]]:
    """数字员工自己的 GitLab 令牌，只发给 GitLab 主机。

    资源 URL 团队成员都能改；不限主机的话，填一个外部地址就能把员工的令牌钓走。
    GitLab 主机认：团队空间连过的 GitLab（``gitlab_hosts``，控制面随运行下发；连接只有空间管理员能加）、
    ``GITLAB_URL`` / ``GITLAB_HOST``（员工环境变量）、平台设置的 GitLab 地址。
    """
    token = (env or {}).get("GITLAB_TOKEN") or ""
    parts = urllib.parse.urlsplit(git_url)
    if not token or parts.scheme not in ("http", "https") or not parts.hostname:
        return []
    allowed = {_host(env.get("GITLAB_URL")), _host(env.get("GITLAB_HOST")), *(_host(h) for h in gitlab_hosts)}
    try:
        from awb_common.admin import platform_settings as platset

        allowed.add(_host(platset.gitlab_base_url()))
    except Exception:  # noqa: BLE001 - 平台设置不可用时只认员工自己的环境变量
        pass
    if parts.hostname not in allowed - {None}:
        return []
    origin = f"{parts.scheme}://{parts.hostname}" + (f":{parts.port}" if parts.port else "") + "/"
    basic = base64.b64encode(f"oauth2:{token}".encode()).decode()
    return [(f"http.{origin}.extraHeader", f"Authorization: Basic {basic}")]


# ---------------------------------------------------------------------------
# 路径
# ---------------------------------------------------------------------------


def _workspaces_root(operator: Operator) -> Path:
    return Path(operator.personal_root).resolve() / "workspaces"


def _inside(raw: Path, root: Path) -> Path:
    """不是 symlink、解析后仍在 root 里（隔离不变量 4）。"""
    if raw.is_symlink():
        raise RepoError(f"refusing symlink: {raw}", "fs_path_escape")
    resolved = raw.resolve()
    if not resolved.is_relative_to(root):
        raise RepoError(f"path escapes personal root: {raw}", "fs_path_escape")
    return resolved


def _workspace_path(store: Any, operator: Operator, name: str) -> Path:
    if not WORKSPACE_RE.match(name or ""):
        raise RepoError(f"invalid workspace name: {name!r}", "bad_params")
    ws = store.get_workspace(operator, name)
    if ws is None:
        try:
            ws = store.create_workspace(operator, name)
        except ValueError:  # 并发创建撞了唯一键，用对方那份
            ws = store.get_workspace(operator, name)
            if ws is None:
                raise
    path = Path(ws.path)
    if not path.exists() and not path.is_symlink():
        path.mkdir(parents=True)
        chown_path_to_operator(path, uid=operator.unix_uid, gid=operator.unix_gid, mode=0o755)
    return _inside(path, _workspaces_root(operator))


def _repo(operator: Operator, repo_path: str | Path) -> Path:
    repo = _inside(Path(repo_path), _workspaces_root(operator))
    if not (repo / ".git").is_dir():
        raise RepoError(f"not a git checkout: {repo}", "team_repo_not_git")
    return repo


def _worktree_path(repo: Path, branch: str) -> Path:
    if not BRANCH_RE.match(branch or ""):
        raise RepoError(f"invalid branch: {branch!r}", "bad_params")
    path = repo.parent / WORKTREES_DIR / branch[len("agent/") :]
    for p in (path.parent.parent, path.parent, path):
        if p.is_symlink():
            raise RepoError(f"refusing symlink: {p}", "fs_path_escape")
    return path


# ---------------------------------------------------------------------------
# 对外
# ---------------------------------------------------------------------------


def resolve_base_ref(settings: Settings, operator: Operator, repo: Path, ref: str | None = None) -> str | None:
    """新任务分支从哪里分出来：指定 ref 优先取远端的（fetch 后才是新的），其次 tag / commit；
    没指定就用远端默认分支（Multica getRemoteDefaultBranch 的顺序）。仓库一个提交都没有返回 None。"""
    if ref and (ref.startswith("-") or any(c.isspace() for c in ref)):
        raise RepoError(f"invalid ref: {ref!r}", "bad_params")
    candidates = [f"origin/{ref}", ref] if ref else ["origin/HEAD", "origin/main", "origin/master", "HEAD"]
    for candidate in candidates:
        code, _ = _git(settings, operator, repo, "rev-parse", "--verify", "--quiet", f"{candidate}^{{commit}}", check=False)
        if code == 0:
            return candidate
    if ref:
        raise RepoError(f"ref not found: {ref}", "team_repo_ref_not_found")
    return None


#: 运行环境变量（节点按空间设置 vcs_co_author 给，见 runner.build_turn_request）；没有就不动提交信息
COAUTHOR_ENV = "BEATRICE_COAUTHOR_TRAILER"
COAUTHOR_HOOK_MARKER = "# beatrice:prepare-commit-msg:co-authored-by"
COAUTHOR_HOOK = f"""#!/bin/sh
{COAUTHOR_HOOK_MARKER}
# 数字员工提交时在末尾加触发人的 Co-authored-by；开关在运行环境变量里，关了就是空操作。
[ -n "${COAUTHOR_ENV}" ] || exit 0
case "$2" in merge|squash) exit 0 ;; esac
grep -qxF "${COAUTHOR_ENV}" "$1" 2>/dev/null && exit 0
git interpret-trailers --in-place --trailer "${COAUTHOR_ENV}" "$1"
"""


def install_coauthor_hook(operator: Operator, repo: Path) -> None:
    """主检出的 ``.git/hooks/prepare-commit-msg``（各任务 worktree 共用）。仓库自带的同名 hook 不覆盖；
    节点是 root，沿 ``O_NOFOLLOW`` 逐级打开，operator 把 ``.git`` / ``hooks`` / 文件换成链接也写不到别处。"""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fds: list[int] = []
    try:
        fds.append(os.open(repo, flags))
        fds.append(os.open(".git", flags, dir_fd=fds[-1]))
        try:
            fds.append(os.open("hooks", flags, dir_fd=fds[-1]))
        except FileNotFoundError:
            os.mkdir("hooks", 0o755, dir_fd=fds[-1])
            fds.append(os.open("hooks", flags, dir_fd=fds[-1]))
            _chown_fd(operator, fds[-1], 0o755)
        name = "prepare-commit-msg"
        try:
            with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fds[-1]), encoding="utf-8", errors="replace") as fh:
                current = fh.read()
        except FileNotFoundError:
            current = ""
        if current == COAUTHOR_HOOK or (current and COAUTHOR_HOOK_MARKER not in current):
            return
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o755, dir_fd=fds[-1])
        try:
            os.write(fd, COAUTHOR_HOOK.encode())
            _chown_fd(operator, fd, 0o755)
        finally:
            os.close(fd)
    except OSError as e:  # 装不上只是少一个 trailer，不挡运行
        logging.getLogger(__name__).warning("co-author hook not installed in %s: %s", repo, e)
    finally:
        for fd in fds:
            os.close(fd)


def _chown_fd(operator: Operator, fd: int, mode: int) -> None:
    if operator.unix_uid is None or operator.unix_gid is None:
        return
    try:
        os.fchown(fd, int(operator.unix_uid), int(operator.unix_gid))
        os.fchmod(fd, mode)
    except OSError:  # 非 root 的单测环境
        pass


def prepare_project_workspace(
    settings: Settings,
    store: Any,
    operator: Operator,
    *,
    workspace: str,
    source: str,
    git_url: str | None = None,
    ref: str | None = None,
    blob_path: str | Path | None = None,
    load_blob: Callable[[], ContextManager[Path]] | None = None,
    env: dict[str, str] | None = None,
    gitlab_hosts: list[str] | tuple[str, ...] = (),
) -> dict[str, Any]:
    """在数字员工工位里建 / 复用项目工作区。返回 ``{"path", "is_git", "base_ref"}``：

    - ``git``：首次 clone 到 ``<工作区>/repo``，之后 fetch；``base_ref`` 是新任务分支的起点
    - ``upload``：工作区还是空的才解压 ``blob_path``（zip）；之后的运行在原目录上继续
    - ``empty``：空目录
    """
    ws = _workspace_path(store, operator, workspace)
    if source == "git":
        if not git_url or git_url.startswith("-"):
            raise RepoError("git_url required", "bad_params")
        repo = ws / REPO_DIR
        auth = auth_config(git_url, env or {}, gitlab_hosts)
        if repo.is_symlink():
            raise RepoError(f"refusing symlink: {repo}", "fs_path_escape")
        if (repo / ".git").is_dir():
            _git(settings, operator, repo, "remote", "set-url", "origin", git_url)
            _git(settings, operator, repo, "fetch", "--prune", "origin", config=auth, timeout=CLONE_TIMEOUT)
        elif repo.exists():
            raise RepoError(f"{repo} exists but is not a git checkout", "team_repo_corrupt")
        else:
            _git(settings, operator, ws, "clone", "--", git_url, REPO_DIR, config=auth, timeout=CLONE_TIMEOUT)
        install_coauthor_hook(operator, repo)
        return {"path": str(repo), "is_git": True, "base_ref": resolve_base_ref(settings, operator, repo, ref)}
    if source == "upload":
        if not blob_path and load_blob is None:
            raise RepoError("upload archive required", "bad_params")
        # Check before acquiring the archive: initialized projects reuse their
        # operator-owned contents and must not download an unused ZIP each run.
        if not any(p.name != fsmod.AWB_UPLOAD_TMP_DIR_NAME for p in ws.iterdir()):
            with load_blob() if load_blob is not None else nullcontext(Path(blob_path)) as archive:
                _extract_upload(operator, ws, archive)
    elif source != "empty":
        raise RepoError(f"unknown source: {source!r}", "bad_params")
    return {"path": str(ws), "is_git": (ws / ".git").is_dir(), "base_ref": None}


def _extract_upload(operator: Operator, ws: Path, blob_path: Path) -> None:
    """工作区归 operator：临时目录和 zip 都经目录 fd 建、写（O_NOFOLLOW / O_EXCL），中途被换成软链也写不到别处。"""
    uid, gid = operator.unix_uid, operator.unix_gid
    ws_fd = os.open(ws, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        remove_operator_entry(ws_fd, fsmod.AWB_UPLOAD_TMP_DIR_NAME)  # 上次被打断的残留
        tmp_fd = open_operator_dir(ws_fd, (fsmod.AWB_UPLOAD_TMP_DIR_NAME,), uid=uid, gid=gid, mode=0o700)
        try:
            archive = "team-project.zip"
            out = os.open(archive, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=tmp_fd)
            try:
                with open(blob_path, "rb") as src, os.fdopen(os.dup(out), "wb") as dst:
                    shutil.copyfileobj(src, dst)
                chown_fd_to_operator(out, uid=uid, gid=gid, mode=0o600)
            finally:
                os.close(out)
            try:
                fsmod.fs_extract_archive(
                    ws,
                    f"{fsmod.AWB_UPLOAD_TMP_DIR_NAME}/{archive}",
                    delete_archive=True,
                    personal_root=operator.personal_root,
                    owner_uid=uid,
                    owner_gid=gid,
                )
            except fsmod.FsError as e:
                raise RepoError(e.message, e.code) from e
            finally:
                try:
                    os.unlink(archive, dir_fd=tmp_fd)
                except FileNotFoundError:
                    pass
        finally:
            os.close(tmp_fd)
        try:
            os.rmdir(fsmod.AWB_UPLOAD_TMP_DIR_NAME, dir_fd=ws_fd)
        except OSError:  # zip 里自带同名目录时留着
            pass
    finally:
        os.close(ws_fd)


def ensure_issue_worktree(
    settings: Settings, operator: Operator, repo_path: str | Path, branch: str, *, base_ref: str | None = None
) -> str:
    """给任务开 worktree（Multica worktree 模式）：已存在就复用；分支已有（上一轮的成果）就接着用；
    否则从 ``base_ref``（缺省远端默认分支）新开、不跟踪上游。返回 worktree 路径。"""
    repo = _repo(operator, repo_path)
    path = _worktree_path(repo, branch)
    if path.exists():
        if (path / ".git").exists():
            code, out = _git(settings, operator, path, "rev-parse", "--abbrev-ref", "HEAD", check=False)
            if code == 0 and out.strip() == branch:
                return str(path)
        raise RepoError(f"{path} is occupied by something else", "team_repo_worktree_conflict")
    _git(settings, operator, repo, "worktree", "prune")
    has_branch = _git(settings, operator, repo, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}", check=False)[0] == 0
    if has_branch:
        args = ["worktree", "add", str(path), branch]
    else:
        base = base_ref or resolve_base_ref(settings, operator, repo)
        if not base:
            raise RepoError("repository has no commit to branch from", "team_repo_empty")
        args = ["worktree", "add", "--no-track", "-b", branch, str(path), base]
    try:
        _git(settings, operator, repo, *args)
    except RepoError as e:
        if "already" in e.message:  # 同一分支已在别的 worktree 里（同任务两次运行重叠）
            raise RepoError(e.message, "team_repo_branch_busy") from e
        raise
    return str(path)


def branch_start(settings: Settings, operator: Operator, repo_path: str | Path, start_from: str | None) -> str | None:
    """接手别人的任务：新分支从前一个人推上去的分支（``origin/<start_from>``）开；远端没有这条分支返回 None。"""
    if not start_from:
        return None
    try:
        return resolve_base_ref(settings, operator, _repo(operator, repo_path), start_from)
    except RepoError:
        return None


def push_issue_branch(
    settings: Settings, operator: Operator, repo_path: str | Path, branch: str, *, start_ref: str | None,
    auth: list[tuple[str, str]],
) -> dict[str, Any] | None:
    """运行结束把任务分支推到远端（同名分支）。分支不在了（没改动被删了）或相对起点没有新提交时不推，返回 None；
    推成功 ``{"ok": True, "sha"}``，推不上去 ``{"ok": False, "error"}``（git 原文最后几行）。"""
    repo = _repo(operator, repo_path)
    ref = f"refs/heads/{branch}"
    code, sha = _git(settings, operator, repo, "rev-parse", "--verify", "--quiet", ref, check=False)
    if code != 0:
        return None
    if start_ref:
        code, count = _git(settings, operator, repo, "rev-list", "--count", f"{start_ref}..{ref}", check=False)
        if code == 0 and count.strip() == "0":
            return None
    try:
        _git(settings, operator, repo, "push", "origin", f"{ref}:{ref}", config=auth, timeout=CLONE_TIMEOUT)
    except RepoError as e:
        return {"ok": False, "error": "\n".join(e.message.strip().splitlines()[-5:])[:1000]}
    return {"ok": True, "sha": sha.strip()}


#: 主检出里记「老副本已推过」的 git 配置项（写在仓库里，节点不用以 root 往 operator 目录写标记文件）
LEGACY_PUSHED_KEY = "beatrice.legacyPushed"


def push_legacy_copy(
    settings: Settings, operator: Operator, repo_path: str | Path, branch: str, *, auth: list[tuple[str, str]],
    identity: list[tuple[str, str]],
) -> dict[str, Any] | None:
    """项目从「每名员工一份的目录」转成 Git 后：这名员工工位里的老文件（和 ``repo/`` 并排放着）整份提交成
    ``branch``（基于远端默认分支）推上去，只推一次，原文件不动。没有老文件、已推过返回 None。

    用主检出的索引临时装老文件（``--work-tree=<工位>``，排除 repo/ worktrees/），commit-tree 出提交后把索引还原成 HEAD，
    全程以 operator 身份跑 git，不复制文件。"""
    repo = _repo(operator, repo_path)
    ws = repo.parent
    if _git(settings, operator, repo, "config", "--get", LEGACY_PUSHED_KEY, check=False)[0] == 0:
        return None
    skip = {REPO_DIR, WORKTREES_DIR, fsmod.AWB_UPLOAD_TMP_DIR_NAME}
    if not any(p.name not in skip for p in ws.iterdir()):
        _git(settings, operator, repo, "config", LEGACY_PUSHED_KEY, "true")
        return None
    base = resolve_base_ref(settings, operator, repo)
    excludes = [f":(exclude){name}" for name in sorted(skip)]
    try:
        _git(settings, operator, repo, "read-tree", *([base] if base else ["--empty"]))
        _git(settings, operator, ws, f"--git-dir={repo / '.git'}", f"--work-tree={ws}", "add", "-A", "--", ".", *excludes)
        _, tree = _git(settings, operator, repo, "write-tree")
        _, commit = _git(settings, operator, repo, "commit-tree", tree.strip(), *(["-p", base] if base else []),
                         "-m", "Files from this employee's workspace before the project moved to Git", config=identity)
    finally:
        _git(settings, operator, repo, "read-tree", "HEAD", check=False)
    ref = f"refs/heads/{branch}"
    try:
        _git(settings, operator, repo, "push", "origin", f"{commit.strip()}:{ref}", config=auth, timeout=CLONE_TIMEOUT)
    except RepoError as e:
        return {"ok": False, "error": "\n".join(e.message.strip().splitlines()[-5:])[:1000]}
    _git(settings, operator, repo, "config", LEGACY_PUSHED_KEY, "true")
    return {"ok": True, "sha": commit.strip()}


def drop_empty_issue_branch(
    settings: Settings, operator: Operator, repo_path: str | Path, branch: str, *, base_ref: str | None = None
) -> bool:
    """运行结束后：worktree 干净、分支相对起点没有任何提交，就删掉 worktree 和分支（Multica
    「没有产生改动的运行不留下任何东西」）。承载了之前几轮成果的分支、有未提交改动的都保留。"""
    repo = _repo(operator, repo_path)
    path = _worktree_path(repo, branch)
    if path.exists():
        code, out = _git(settings, operator, path, "status", "--porcelain", check=False)
        if code != 0 or out.strip():
            return False
    if _git(settings, operator, repo, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}", check=False)[0] != 0:
        return False
    base = base_ref or resolve_base_ref(settings, operator, repo)
    if not base:
        return False
    code, out = _git(settings, operator, repo, "rev-list", "--count", f"{base}..refs/heads/{branch}", check=False)
    if code != 0 or out.strip() != "0":
        return False
    if path.exists():
        _git(settings, operator, repo, "worktree", "remove", "--force", str(path))
    _git(settings, operator, repo, "branch", "-D", branch)
    return True


def download_blob(settings: Settings, blob_id: str, dest: Path, *, timeout: float = 300.0) -> Path:
    """从控制面取上传的项目 zip（``GET /team/node/v1/blobs/{id}``，节点凭证）。"""
    from awb_node.node_credential import resolve_credential

    base = str(getattr(settings, "control_plane_url", "") or "").rstrip("/")
    if not base:
        raise RepoError("control_plane_url is not configured", "team_repo_blob_unavailable")
    request = urllib.request.Request(
        f"{base}/team/node/v1/blobs/{urllib.parse.quote(blob_id, safe='')}",
        headers={
            "Authorization": f"Bearer {resolve_credential(settings)}",
            "X-Node-Id": str(getattr(settings, "node_id", "") or ""),
        },
    )
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response, open(dest, "wb") as fh:
            shutil.copyfileobj(response, fh)
    except OSError as e:  # URLError / HTTPError 都是 OSError
        dest.unlink(missing_ok=True)
        raise RepoError(f"blob download failed: {e}", "team_repo_blob_unavailable") from e
    return dest


def admin_handlers(node_ops: Any) -> dict[str, Any]:
    """``team_repo_prepare {user_id, workspace, source, git_url?, ref?, blob_id?, env?}``：CP 预热 / 测试用。"""
    from awb_common.node_ops import NodeOpsError

    def prepare(params: dict[str, Any]) -> dict[str, Any]:
        operator = node_ops._operator(params)  # noqa: SLF001 - 与 NodeOperations 内置操作同一套取 operator
        source = str(params.get("source") or "")
        blob_path: Path | None = None
        try:
            if source == "upload":
                blob_id = str(params.get("blob_id") or "")
                if not blob_id:
                    raise RepoError("blob_id required", "bad_params")
                blob_path = download_blob(
                    node_ops.settings, blob_id, Path(node_ops.settings.data_dir) / "team-blob-cache" / f"{blob_id}.zip"
                )
            return prepare_project_workspace(
                node_ops.settings,
                node_ops.store,
                operator,
                workspace=str(params.get("workspace") or ""),
                source=source,
                git_url=params.get("git_url") or None,
                ref=params.get("ref") or None,
                blob_path=blob_path,
                env=dict(params.get("env") or {}),
            )
        except RepoError as e:
            raise NodeOpsError(e.message, e.code) from e
        finally:
            if blob_path is not None:
                blob_path.unlink(missing_ok=True)

    return {"team_repo_prepare": prepare}
