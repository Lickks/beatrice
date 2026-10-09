"""Git 与 worktree:G-01 ~ G-08。"""

from __future__ import annotations

import pytest

from lab import Node, acc_name

_INIT_REPO = (
    "git init -q -b main && git config user.email acc@example.com && "
    "git config user.name acc && echo one > f1.txt && git add -A && git commit -q -m init"
)


@pytest.fixture
def git_workspace(me: Node, workspace: str) -> str:
    """带一个已提交仓库的临时工作区。"""
    r = me.must("workspace_exec", {"workspace": workspace, "cmd": _INIT_REPO})
    assert r["exitCode"] == 0, f"仓库初始化应成功: {r}"
    return workspace


@pytest.mark.case("G-01")
def test_git_status_lists_changes(me: Node, git_workspace: str) -> None:
    me.must("fs_write", {"workspace": git_workspace, "path": "f1.txt", "content": "changed"})
    me.must("fs_write", {"workspace": git_workspace, "path": "f2.txt", "content": "new"})

    status = me.must("git_status", {"workspace": git_workspace})
    assert status["is_git_repo"] is True
    by_path = {f["path"]: f["kind"] for f in status["files"]}
    assert by_path.get("f1.txt") == "modified"
    assert by_path.get("f2.txt") == "untracked"


@pytest.mark.case("G-02")
def test_git_check_ignore(me: Node, git_workspace: str) -> None:
    me.must("fs_write", {"workspace": git_workspace, "path": ".gitignore", "content": "ignored.txt\n"})
    me.must("fs_write", {"workspace": git_workspace, "path": "ignored.txt", "content": "x"})
    me.must("fs_write", {"workspace": git_workspace, "path": "kept.txt", "content": "y"})

    ignore = me.must("git_check_ignore", {"workspace": git_workspace, "paths": ["ignored.txt", "kept.txt"]})
    assert ignore["paths"] == ["ignored.txt"]


@pytest.mark.case("G-03")
def test_git_exec_rejects_command_outside_allowlist(me: Node, git_workspace: str) -> None:
    before = me.must("git_status", {"workspace": git_workspace})

    r = me.rpc("git_exec", {"workspace": git_workspace, "argv": ["branch", "-D", "main"]})
    assert not r.ok, f"白名单外的危险命令应被拒: {r.status} {r.body!r:.300}"
    assert r.code == "git_exec_command_denied"

    after = me.must("git_status", {"workspace": git_workspace})
    assert after == before, "被拒的命令不应改变仓库状态"


@pytest.mark.case("G-04")
def test_worktree_create_and_remove(me: Node, git_workspace: str) -> None:
    name = acc_name("wt")
    created = me.must("worktree_create", {"workspace": git_workspace, "name": name})
    assert created["branch"] == f"beatrice/{name}"
    assert created["rel"] == f".beatrice-worktrees/{name}"

    listed = me.must("fs_list", {"workspace": git_workspace, "path": ".beatrice-worktrees"})
    assert name in {e["name"] for e in listed["entries"]}

    removed = me.must("worktree_remove", {"workspace": git_workspace, "name": name, "dir": ".beatrice-worktrees"})
    assert removed["removed"] is True

    listed_after = me.must("fs_list", {"workspace": git_workspace, "path": ".beatrice-worktrees"})
    assert name not in {e["name"] for e in listed_after["entries"]}


@pytest.mark.case("G-05")
def test_worktree_branches_scoped_to_its_own_checkout(me: Node, git_workspace: str) -> None:
    name = acc_name("wt")
    created = me.must("worktree_create", {"workspace": git_workspace, "name": name})

    in_worktree = me.must("worktree_branches", {"workspace": git_workspace, "cwd": created["rel"]})
    assert in_worktree["current"] == f"beatrice/{name}"

    at_root = me.must("worktree_branches", {"workspace": git_workspace})
    assert at_root["current"] == "main"

    me.must("worktree_remove", {"workspace": git_workspace, "name": name, "dir": ".beatrice-worktrees"})


@pytest.mark.case("G-06")
def test_worktree_on_ssh_project_errors_explicitly(me: Node) -> None:
    host_id = "sshwalk-target"
    hosts = me.must("ssh_host_list", {})["hosts"]
    if not any(h["id"] == host_id for h in hosts):
        pytest.skip(f"平台未登记 SSH 靶机主机 {host_id!r}")

    project_dir = "/home/sshtest"
    project_name = acc_name("g06")
    me.must("ssh_project_add", {"host": host_id, "dir": project_dir, "name": project_name})
    try:
        r_detect = me.rpc("worktree_detect", {"workspace": project_name})
        assert not r_detect.ok, f"SSH 项目上探测 worktree 应明确报错: {r_detect.status} {r_detect.body!r:.300}"

        r_create = me.rpc("worktree_create", {"workspace": project_name, "name": "x"})
        assert not r_create.ok, f"SSH 项目上建 worktree 应明确报错: {r_create.status} {r_create.body!r:.300}"
    finally:
        me.rpc("ssh_project_remove", {"host": host_id, "dir": project_dir})


@pytest.mark.case("G-07")
def test_legacy_worktree_dir_still_recognized(me: Node, git_workspace: str) -> None:
    name = acc_name("legacy")
    fabricate = (
        f"mkdir -p .cindy-worktrees && "
        f"git worktree add -b beatrice/{name} .cindy-worktrees/{name}"
    )
    r = me.must("workspace_exec", {"workspace": git_workspace, "cmd": fabricate})
    assert r["exitCode"] == 0, f"构造老版本 worktree 应成功: {r}"

    listed = me.must("fs_list", {"workspace": git_workspace, "path": ".cindy-worktrees"})
    assert name in {e["name"] for e in listed["entries"]}

    removed = me.must(
        "worktree_remove", {"workspace": git_workspace, "name": name, "dir": ".cindy-worktrees"}
    )
    assert removed["removed"] is True

    listed_after = me.must("fs_list", {"workspace": git_workspace, "path": ".cindy-worktrees"})
    assert name not in {e["name"] for e in listed_after["entries"]}


@pytest.mark.case("G-08")
def test_check_ignore_survives_paths_beyond_symlink(me: Node, git_workspace: str) -> None:
    # 文件树会把已展开的符号链接目录（如 `.claude/skills/x -> .agents/skills/x`）下的
    # 文件一起送来；git 对这种路径整批 fatal，不能连带其余路径的结果一起丢。
    setup = "mkdir -p real/sub && echo x > real/sub/f.txt && ln -s real link && printf 'ignored.txt\\n' > .gitignore"
    r = me.must("workspace_exec", {"workspace": git_workspace, "cmd": setup})
    assert r["exitCode"] == 0, f"构造符号链接目录应成功: {r}"
    me.must("fs_write", {"workspace": git_workspace, "path": "ignored.txt", "content": "x"})

    ignore = me.must(
        "git_check_ignore",
        {"workspace": git_workspace, "paths": ["ignored.txt", "f1.txt", "link", "link/sub", "link/sub/f.txt"]},
    )
    assert ignore["paths"] == ["ignored.txt"]
