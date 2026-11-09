"""第 3 项节点：项目工作区（clone / fetch / zip / 空目录）与任务 worktree。

真实路径里 git 经 spawn_as_operator（root + bwrap）跑；这里把 ``repos.run_git`` 换成直接跑 git，
其余（路径校验、argv、凭据注入、解压）走真代码。root 才能验的属主部分单独 skip。
"""

from __future__ import annotations

import os
import subprocess
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_common.store.types import Operator, Workspace
from awb_node.team import install_admin_handlers, repos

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
    calls: list[tuple[list[str], dict[str, str]]] = []

    def fake_run(settings, operator, args, *, cwd, config, timeout):  # noqa: ANN001
        e = repos.with_git_config({"PATH": os.environ["PATH"], "HOME": str(tmp_path), "GIT_CONFIG_NOSYSTEM": "1",
                                   **GIT_ID}, config)
        calls.append((list(args), e))
        p = subprocess.run(["git", *args], cwd=cwd, env=e, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr

    monkeypatch.setattr(repos, "run_git", fake_run)
    monkeypatch.setattr("awb_common.admin.platform_settings.gitlab_base_url", lambda: "https://gitlab.corp")
    src = tmp_path / "src"
    src.mkdir()
    sh(src, "init", "-q", "-b", "main")
    (src / "a.txt").write_text("one\n")
    sh(src, "add", "-A")
    sh(src, "commit", "-q", "-m", "init")
    sh(src, "branch", "dev")
    bare = tmp_path / "src.git"
    sh(tmp_path, "clone", "-q", "--bare", str(src), str(bare))
    op = Operator(id="op1", name="op1", display_name="Emp", personal_root=str(tmp_path / "op1"), created_at="t")
    (tmp_path / "op1" / "workspaces").mkdir(parents=True)
    return SimpleNamespace(tmp=tmp_path, src=src, bare=bare, op=op, store=FakeStore(), calls=calls, settings=None)


def prepare(e: SimpleNamespace, **kw):  # noqa: ANN201
    return repos.prepare_project_workspace(e.settings, e.store, e.op, **kw)


def code(fn) -> str:  # noqa: ANN001
    with pytest.raises(repos.RepoError) as info:
        fn()
    return info.value.code


def test_git_clone_then_fetch(env: SimpleNamespace) -> None:
    r = prepare(env, workspace="tp-a-b", source="git", git_url=str(env.bare))
    repo = Path(r["path"])
    assert repo == Path(env.op.personal_root).resolve() / "workspaces" / "tp-a-b" / "repo"
    assert r["is_git"] and r["base_ref"] == "origin/HEAD" and (repo / "a.txt").read_text() == "one\n"
    assert ["clone", "--", str(env.bare), "repo"] in [c[0] for c in env.calls]

    (env.src / "b.txt").write_text("two\n")
    sh(env.src, "add", "-A")
    sh(env.src, "commit", "-q", "-m", "second")
    sh(env.src, "push", "-q", str(env.bare), "main")
    r2 = prepare(env, workspace="tp-a-b", source="git", git_url=str(env.bare), ref="dev")
    assert r2["path"] == r["path"] and r2["base_ref"] == "origin/dev"
    assert sh(repo, "rev-parse", "origin/main") == sh(env.src, "rev-parse", "main")
    assert code(lambda: prepare(env, workspace="tp-a-b", source="git", git_url=str(env.bare), ref="nope")) \
        == "team_repo_ref_not_found"


def test_gitlab_token_only_goes_to_gitlab_host_and_never_into_argv(env: SimpleNamespace) -> None:
    cfg = repos.auth_config("https://gitlab.corp/team/app.git", {"GITLAB_TOKEN": "glpat-secret"})
    assert cfg[0][0] == "http.https://gitlab.corp/.extraHeader" and cfg[0][1].startswith("Authorization: Basic ")
    assert repos.auth_config("https://evil.example/x.git", {"GITLAB_TOKEN": "glpat-secret"}) == []
    assert repos.auth_config("https://git.mine/x.git", {"GITLAB_TOKEN": "t", "GITLAB_URL": "https://git.mine"}) != []
    # 团队空间连过的 GitLab 也认，不用再给员工配 GITLAB_URL
    assert repos.auth_config("http://10.0.9.222/a/b.git", {"GITLAB_TOKEN": "t"}, ["http://10.0.9.222"]) != []
    assert repos.auth_config("http://10.0.9.223/a/b.git", {"GITLAB_TOKEN": "t"}, ["http://10.0.9.222"]) == []
    assert repos.auth_config("git@gitlab.corp:team/app.git", {"GITLAB_TOKEN": "t"}) == []
    assert repos.auth_config("https://gitlab.corp/x.git", {}) == []

    env_ = repos.with_git_config({"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "safe.directory"}, cfg)
    assert env_["GIT_CONFIG_COUNT"] == "2" and env_["GIT_CONFIG_KEY_1"] == cfg[0][0]
    assert "ext" not in env_["GIT_ALLOW_PROTOCOL"].split(":")

    # 克隆失败也无妨，只看令牌走了哪条路
    code(lambda: prepare(env, workspace="tp-tok", source="git", git_url="https://gitlab.corp:1/x.git",
                         env={"GITLAB_TOKEN": "glpat-secret"}))
    args, e = env.calls[-1]
    assert not any("glpat" in a for a in args)
    assert any(k.startswith("GIT_CONFIG_VALUE") and "Basic" in v for k, v in e.items())
    config = Path(env.op.personal_root) / "workspaces" / "tp-tok"
    assert not any("glpat" in p.read_text(errors="ignore") for p in config.rglob("*") if p.is_file())


def _zip(path: Path, entries: dict[str, str]) -> Path:
    with zipfile.ZipFile(path, "w") as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return path


def test_upload_extracts_once_and_empty_is_empty(env: SimpleNamespace) -> None:
    z = _zip(env.tmp / "p.zip", {"src/main.c": "int main(){}", "README": "hi"})
    r = prepare(env, workspace="tp-up", source="upload", blob_path=z)
    ws = Path(r["path"])
    assert (ws / "src/main.c").read_text() == "int main(){}" and not r["is_git"]
    assert not (ws / ".awb-upload-tmp").exists() and z.exists()

    (ws / "README").write_text("edited by agent")
    z2 = _zip(env.tmp / "p2.zip", {"README": "new upload"})
    prepare(env, workspace="tp-up", source="upload", blob_path=z2)
    assert (ws / "README").read_text() == "edited by agent"

    e = prepare(env, workspace="tp-empty", source="empty")
    assert Path(e["path"]).is_dir() and list(Path(e["path"]).iterdir()) == [] and e["base_ref"] is None


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_runner_downloads_upload_only_when_initializing(tmp_path, monkeypatch, engine):
    from awb_node.team.runner import TeamRunner

    op = SimpleNamespace(id="op1", personal_root=str(tmp_path / "op"), unix_uid=None, unix_gid=None)
    Path(op.personal_root, "workspaces").mkdir(parents=True)
    store = FakeStore()
    runner = object.__new__(TeamRunner)
    runner.settings, runner.store = None, store
    runner.materialize_skills = runner.apply_disabled_skills = lambda *args: None
    downloads = []
    extracted = []

    def download(route, target):
        downloads.append(Path(target))
        assert route == "/node/v1/blobs/zip-1"
        Path(target).write_bytes(b"synthetic zip")

    def extract(operator, workspace, archive):
        assert Path(archive).read_bytes() == b"synthetic zip"
        extracted.append(workspace)
        (workspace / "README").write_text("initial", encoding="utf-8")

    runner.cp = SimpleNamespace(download=download)
    monkeypatch.setattr(repos, "_extract_upload", extract)
    request = {"run_id": "run-1", "engine": engine, "workspace": {
        "workspace": "tp-upload", "type": "dir", "source": "upload", "blob_id": "zip-1"}}
    first = runner.prepare_workspace(op, request)
    assert len(downloads) == len(extracted) == 1
    assert not downloads[0].exists()
    readme = Path(first["cwd"], "README")
    readme.write_text("employee change", encoding="utf-8")
    runner.prepare_workspace(op, {**request, "run_id": "run-2"})
    assert len(downloads) == len(extracted) == 1
    assert readme.read_text(encoding="utf-8") == "employee change"
    readme.unlink()
    # An interrupted extraction's private temp directory is not initialized content.
    Path(first["cwd"], repos.fsmod.AWB_UPLOAD_TMP_DIR_NAME).mkdir()
    runner.prepare_workspace(op, {**request, "run_id": "run-3"})
    assert len(downloads) == len(extracted) == 2
    assert all(not path.exists() for path in downloads)


def test_runner_upload_download_failure_cleans_private_temp(tmp_path, monkeypatch):
    from awb_node.team.runner import TeamRunner

    op = SimpleNamespace(id="op1", personal_root=str(tmp_path / "op"), unix_uid=None, unix_gid=None)
    Path(op.personal_root, "workspaces").mkdir(parents=True)
    runner = object.__new__(TeamRunner)
    runner.settings, runner.store = None, FakeStore()
    runner.materialize_skills = runner.apply_disabled_skills = lambda *args: None
    targets = []
    def download(route, target):
        targets.append(Path(target))
        Path(target).write_bytes(b"partial")
        raise RuntimeError("download failed")
    runner.cp = SimpleNamespace(download=download)
    with pytest.raises(RuntimeError, match="download failed"):
        runner.prepare_workspace(op, {"run_id": "run-1", "workspace": {
            "workspace": "tp-upload", "type": "dir", "source": "upload", "blob_id": "zip-1"}})
    assert len(targets) == 1 and not targets[0].exists()


def test_upload_zip_slip_and_bad_inputs_rejected(env: SimpleNamespace) -> None:
    evil = _zip(env.tmp / "evil.zip", {"../../escaped.txt": "x"})
    assert code(lambda: prepare(env, workspace="tp-evil", source="upload", blob_path=evil)).startswith("fs_")
    assert not (env.tmp / "op1" / "escaped.txt").exists() and not (env.tmp / "escaped.txt").exists()
    assert code(lambda: prepare(env, workspace="../x", source="empty")) == "bad_params"
    assert code(lambda: prepare(env, workspace="tp-x", source="local")) == "bad_params"
    assert code(lambda: prepare(env, workspace="tp-x", source="git", git_url="--upload-pack=sh")) == "bad_params"


def test_symlinked_workspace_or_repo_refused(env: SimpleNamespace) -> None:
    outside = env.tmp / "outside"
    outside.mkdir()
    link = Path(env.op.personal_root) / "workspaces" / "tp-link"
    link.symlink_to(outside)
    env.store.rows["tp-link"] = Workspace("ws", "op1", "tp-link", str(link), "t")
    assert code(lambda: prepare(env, workspace="tp-link", source="empty")) == "fs_path_escape"

    ws = Path(env.store.create_workspace(env.op, "tp-r").path)
    (ws / "repo").symlink_to(outside)
    assert code(lambda: prepare(env, workspace="tp-r", source="git", git_url=str(env.bare))) == "fs_path_escape"
    assert code(lambda: repos.ensure_issue_worktree(None, env.op, str(env.src), "agent/e/t")) == "fs_path_escape"


def test_issue_worktree_lifecycle(env: SimpleNamespace) -> None:
    repo = prepare(env, workspace="tp-wt", source="git", git_url=str(env.bare))["path"]
    branch = "agent/emp-a/eng-1"
    wt = Path(repos.ensure_issue_worktree(None, env.op, repo, branch, base_ref="origin/HEAD"))
    assert wt == Path(repo).parent / "worktrees" / "emp-a" / "eng-1"
    assert sh(wt, "rev-parse", "--abbrev-ref", "HEAD") == branch and (wt / "a.txt").exists()
    assert subprocess.run(["git", "rev-parse", "--abbrev-ref", "@{u}"], cwd=wt, capture_output=True).returncode != 0
    assert sh(Path(repo), "status", "--porcelain") == ""  # 主检出看不到 worktree
    assert repos.ensure_issue_worktree(None, env.op, repo, branch) == str(wt)

    # 有未提交改动 → 保留
    (wt / "a.txt").write_text("changed\n")
    assert repos.drop_empty_issue_branch(None, env.op, repo, branch) is False
    # 提交了 → 分支承载成果，保留；删掉 worktree 后再开会接上这条分支
    sh(wt, "commit", "-qam", "work")
    assert repos.drop_empty_issue_branch(None, env.op, repo, branch) is False
    sh(Path(repo), "worktree", "remove", str(wt))
    wt2 = Path(repos.ensure_issue_worktree(None, env.op, repo, branch))
    assert (wt2 / "a.txt").read_text() == "changed\n"

    # 没改动的运行 → worktree 和分支都删掉
    empty = "agent/emp-a/eng-2"
    wt3 = Path(repos.ensure_issue_worktree(None, env.op, repo, empty))
    assert repos.drop_empty_issue_branch(None, env.op, repo, empty) is True
    assert not wt3.exists() and sh(Path(repo), "branch", "--list", empty) == ""

    # 同一分支已在别的 worktree
    sh(Path(repo), "worktree", "remove", str(wt2))
    sh(Path(repo), "worktree", "add", "-q", str(env.tmp / "op1" / "workspaces" / "tp-wt" / "elsewhere"), branch)
    assert code(lambda: repos.ensure_issue_worktree(None, env.op, repo, branch)) == "team_repo_branch_busy"
    assert code(lambda: repos.ensure_issue_worktree(None, env.op, repo, "beatrice/x")) == "bad_params"
    assert code(lambda: repos.ensure_issue_worktree(None, env.op, repo, "agent/a/../../x")) == "bad_params"


def test_branch_is_pushed_only_with_new_commits_and_handoff_starts_from_it(env: SimpleNamespace) -> None:
    """A 推上去的分支，B 接手时从它开；没新提交的分支不推；推不上去报 git 原文。"""
    repo = prepare(env, workspace="tp-a", source="git", git_url=str(env.bare))["path"]
    base = "origin/HEAD"
    wt = Path(repos.ensure_issue_worktree(env.settings, env.op, repo, "agent/e1/s-1", base_ref=base))
    # 还没有新提交：不推
    assert repos.push_issue_branch(env.settings, env.op, repo, "agent/e1/s-1", start_ref=base, auth=[]) is None
    (wt / "temp.py").write_text("print('hi')\n")
    sh(wt, "add", "-A")
    sh(wt, "commit", "-q", "-m", "work")
    pushed = repos.push_issue_branch(env.settings, env.op, repo, "agent/e1/s-1", start_ref=base, auth=[])
    assert pushed == {"ok": True, "sha": sh(wt, "rev-parse", "HEAD")}
    assert sh(env.bare, "rev-parse", "agent/e1/s-1") == pushed["sha"]
    # 分支不存在（没改动被删了）：不推
    assert repos.push_issue_branch(env.settings, env.op, repo, "agent/e9/none", start_ref=base, auth=[]) is None

    # B 的工位：拉下来后新分支从 A 的分支开，看得到 A 的文件；起点之后没新提交就不推
    repo_b = prepare(env, workspace="tp-b", source="git", git_url=str(env.bare))["path"]
    start = repos.branch_start(env.settings, env.op, repo_b, "agent/e1/s-1")
    assert start == "origin/agent/e1/s-1"
    wt_b = Path(repos.ensure_issue_worktree(env.settings, env.op, repo_b, "agent/e2/s-1", base_ref=start))
    assert (wt_b / "temp.py").read_text() == "print('hi')\n"
    assert repos.push_issue_branch(env.settings, env.op, repo_b, "agent/e2/s-1", start_ref=start, auth=[]) is None
    assert repos.branch_start(env.settings, env.op, repo_b, "agent/e7/missing") is None
    assert repos.branch_start(env.settings, env.op, repo_b, None) is None

    # 远端拒收：报 git 的原文
    (wt_b / "b.txt").write_text("b\n")
    sh(wt_b, "add", "-A")
    sh(wt_b, "commit", "-q", "-m", "b")
    sh(Path(repo_b), "remote", "set-url", "origin", str(env.tmp / "gone.git"))
    failed = repos.push_issue_branch(env.settings, env.op, repo_b, "agent/e2/s-1", start_ref=start, auth=[])
    assert failed["ok"] is False and "gone.git" in failed["error"]


def test_old_per_employee_copy_is_pushed_once_as_a_legacy_branch(env: SimpleNamespace) -> None:
    """项目从每名员工一份的目录转成 Git：工位里的老文件（和 repo/ 并排）推成 legacy 分支，原文件不动，只推一次。"""
    repo = prepare(env, workspace="tp-old", source="git", git_url=str(env.bare))["path"]
    ws = Path(repo).parent
    (ws / "src").mkdir()
    (ws / "src" / "temp.py").write_text("print('old')\n")
    identity = [("user.name", "Eve"), ("user.email", "eve@beatrice.invalid")]
    pushed = repos.push_legacy_copy(env.settings, env.op, repo, "legacy/e3", auth=[], identity=identity)
    assert pushed and pushed["ok"]
    files = sh(env.bare, "ls-tree", "-r", "--name-only", "legacy/e3").splitlines()
    # 分支就是这份老副本本身（基于主线，主线有而老副本没有的文件算删掉），不带 repo/ worktrees/
    assert files == ["src/temp.py"]
    assert (ws / "src" / "temp.py").exists() and sh(Path(repo), "status", "--porcelain") == ""
    assert repos.push_legacy_copy(env.settings, env.op, repo, "legacy/e3", auth=[], identity=identity) is None

    # 工位里只有仓库本身：不推
    repo2 = prepare(env, workspace="tp-clean", source="git", git_url=str(env.bare))["path"]
    assert repos.push_legacy_copy(env.settings, env.op, repo2, "legacy/e4", auth=[], identity=identity) is None
    assert sh(env.bare, "branch", "--list", "legacy/e4") == ""


def test_coauthor_hook_follows_env_and_spares_foreign_hooks(env: SimpleNamespace) -> None:
    repo = Path(prepare(env, workspace="tp-co", source="git", git_url=str(env.bare))["path"])
    hook = repo / ".git" / "hooks" / "prepare-commit-msg"
    assert hook.read_text() == repos.COAUTHOR_HOOK and os.access(hook, os.X_OK)
    wt = Path(repos.ensure_issue_worktree(None, env.op, repo, "agent/emp-a/eng-1", base_ref="origin/HEAD"))
    trailer = "Co-authored-by: Alice <alice@beatrice.invalid>"

    def commit(msg: str, **extra: str) -> str:
        (wt / "a.txt").write_text(msg)
        sh(wt, "add", "-A")
        e = {"PATH": os.environ["PATH"], "HOME": str(env.tmp), "GIT_CONFIG_NOSYSTEM": "1", **GIT_ID, **extra}
        subprocess.run(["git", "commit", "-q", "-m", msg], cwd=wt, env=e, check=True, capture_output=True)
        return sh(wt, "log", "-1", "--format=%B").strip()

    assert commit("off") == "off"  # 没有环境变量：不动提交信息
    assert commit("on", **{repos.COAUTHOR_ENV: trailer}) == f"on\n\n{trailer}"
    assert commit("again", **{repos.COAUTHOR_ENV: trailer}).count(trailer) == 1
    # 仓库自带的 hook 不覆盖；旧版本的（带标记）会被换成最新的
    hook.write_text("#!/bin/sh\nexit 0\n")
    prepare(env, workspace="tp-co", source="git", git_url=str(env.bare))
    assert hook.read_text() == "#!/bin/sh\nexit 0\n"
    hook.write_text(f"#!/bin/sh\n{repos.COAUTHOR_HOOK_MARKER}\nold\n")
    prepare(env, workspace="tp-co", source="git", git_url=str(env.bare))
    assert hook.read_text() == repos.COAUTHOR_HOOK
    # hooks 目录被换成链接：不跟着写到别处
    other = env.tmp / "elsewhere"
    other.mkdir()
    (repo / ".git" / "hooks" / "prepare-commit-msg").unlink()
    (repo / ".git" / "hooks").rename(repo / ".git" / "hooks.bak")
    (repo / ".git" / "hooks").symlink_to(other)
    prepare(env, workspace="tp-co", source="git", git_url=str(env.bare))
    assert list(other.iterdir()) == []


def test_empty_repository_has_no_base(env: SimpleNamespace) -> None:
    empty_bare = env.tmp / "empty.git"
    sh(env.tmp, "init", "-q", "--bare", str(empty_bare))
    r = prepare(env, workspace="tp-e", source="git", git_url=str(empty_bare))
    assert r["base_ref"] is None
    assert code(lambda: repos.ensure_issue_worktree(None, env.op, r["path"], "agent/e/t-1")) == "team_repo_empty"


def test_admin_handler_registered_and_maps_errors(env: SimpleNamespace) -> None:
    from awb_common.node_ops import NodeOpsError

    node_ops = SimpleNamespace(extra_handlers={}, settings=SimpleNamespace(data_dir=env.tmp), store=env.store,
                               _operator=lambda params: env.op)
    install_admin_handlers(node_ops)
    handler = node_ops.extra_handlers["team_repo_prepare"]
    assert handler({"user_id": "op1", "workspace": "tp-adm", "source": "empty"})["is_git"] is False
    with pytest.raises(NodeOpsError) as info:
        handler({"user_id": "op1", "workspace": "tp-adm", "source": "upload"})
    assert info.value.code == "bad_params"


@pytest.mark.skipif(os.name == "nt" or os.geteuid() != 0, reason="root 写入后交给 operator 的属主只能以 root 验")
def test_root_written_upload_is_owned_and_writable_by_operator(env: SimpleNamespace) -> None:
    uid = gid = 54321
    os.chown(env.tmp, uid, gid)
    op = Operator(id="op1", name="op1", display_name="Emp", personal_root=env.op.personal_root, created_at="t",
                  unix_uid=uid, unix_gid=gid)
    for p in (Path(op.personal_root), Path(op.personal_root) / "workspaces"):
        os.chown(p, uid, gid)
    z = _zip(env.tmp / "o.zip", {"dir/f.txt": "x"})
    ws = Path(repos.prepare_project_workspace(None, env.store, op, workspace="tp-own", source="upload", blob_path=z)["path"])
    os.chown(ws, uid, gid)  # FakeStore 不 chown；真 store.create_workspace 会
    for p in (ws / "dir", ws / "dir" / "f.txt"):
        st = p.stat()
        assert (st.st_uid, st.st_gid) == (uid, gid), p

    def as_operator() -> None:
        os.setgid(gid)
        os.setuid(uid)

    probe = "cat dir/f.txt && echo y >> dir/f.txt && touch dir/new"
    r = subprocess.run(["sh", "-c", probe], cwd=ws, preexec_fn=as_operator, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


def test_real_spawn_git_runs_through_git_exec(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """``repos._spawn_git`` 接的是 git_exec 的真 ``_spawn_operator``，只把要 root + bwrap 的那层换成直接起进程。

    其余用例都替换了 ``run_git``，``_spawn_operator`` 改签名时它们照样绿，节点上 Git 项目的工位却全挂。
    """
    import awb_node.git.git_exec as git_exec_mod

    def spawn(settings, operator, cmd, *, cwd, env, include_agent_tools, hide_paths, new_session, **kw):  # noqa: ANN001
        return subprocess.Popen(cmd, cwd=cwd, env={**env, "PATH": os.environ["PATH"]}, **kw)

    monkeypatch.setattr(git_exec_mod, "spawn_as_operator", spawn)
    monkeypatch.setattr(git_exec_mod, "build_git_env", lambda *_a: {"HOME": str(tmp_path), "GIT_CONFIG_NOSYSTEM": "1"})
    monkeypatch.setattr(git_exec_mod, "discover_term_hide_paths", lambda _op: [])
    sh(tmp_path, "init", "-q", "-b", "main")
    sh(tmp_path, "commit", "-q", "--allow-empty", "-m", "init")
    op = Operator(id="op1", name="op1", display_name="Emp", personal_root=str(tmp_path), created_at="t")

    code, out, err = repos._spawn_git(None, op, ["rev-parse", "--abbrev-ref", "HEAD"], cwd=tmp_path,  # noqa: SLF001
                                      config=[], timeout=10)
    assert (code, out.strip(), err) == (0, "main", "")
