"""worktree.py 生命周期单元测试 — 用临时 git 仓库验证 detect/branches/suggest/create/remove。"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from awb_server.worktree import (
    _git_subprocess_env,
    create,
    detect,
    list_branches,
    remove,
    suggest_name,
    validate_worktree_name,
)


def _git(repo: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=str(repo), check=True, capture_output=True, text=True)


@pytest.fixture()
def git_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "t@example.com")
    _git(repo, "config", "user.name", "Tester")
    (repo / "README.md").write_text("hello", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "init")
    (repo / "feature.txt").write_text("feature", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "feature")
    return repo


def test_detect_git_repo(git_repo: Path) -> None:
    info = detect(git_repo)
    assert info["git_installed"] is True
    assert info["is_git_repo"] is True
    assert info["is_inside_worktree"] is False
    assert info["current_branch"] == "main"
    assert info["repo_root"] == str(git_repo.resolve())


def test_git_env_sets_process_local_safe_directory() -> None:
    env = _git_subprocess_env()
    assert env["GIT_CONFIG_COUNT"] == "1"
    assert env["GIT_CONFIG_KEY_0"] == "safe.directory"
    assert env["GIT_CONFIG_VALUE_0"] == "*"


def test_detect_non_git(tmp_path: Path) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    info = detect(plain)
    assert info["git_installed"] is True
    assert info["is_git_repo"] is False
    assert info["repo_root"] is None


def test_detect_inside_worktree(git_repo: Path) -> None:
    meta = create(git_repo, "alpha", "main")
    wt = Path(meta["path"])
    info = detect(wt)
    assert info["is_git_repo"] is True
    assert info["is_inside_worktree"] is True
    assert info["current_branch"] == "cindy/alpha"


def test_list_branches_after_create(git_repo: Path) -> None:
    create(git_repo, "bravo", "main")
    res = list_branches(git_repo)
    assert "cindy/bravo" in res["branches"]
    assert res["current"] == "main"


def test_suggest_name_avoids_taken(git_repo: Path) -> None:
    create(git_repo, "charlie", "main")
    for _ in range(20):
        name = suggest_name(git_repo)
        assert name != "charlie"
        assert validate_worktree_name(name) is None


def test_create_and_remove_roundtrip(git_repo: Path) -> None:
    meta = create(git_repo, "delta", "main")
    wt = Path(meta["path"])
    assert wt.is_dir()
    assert meta["branch"] == "cindy/delta"
    assert wt.parent.name == ".cindy-worktrees"
    assert (wt / "README.md").exists()

    removed = remove(git_repo, "delta")
    assert removed is True
    assert not wt.exists()
    # 分支保留(与桌面口径一致: 只删目录, 不带 -D)。
    branches = list_branches(git_repo)["branches"]
    assert "cindy/delta" in branches


def test_create_invalid_name(git_repo: Path) -> None:
    from awb_server.worktree import WorktreeError

    with pytest.raises(WorktreeError):
        create(git_repo, "../evil", "main")
    with pytest.raises(WorktreeError):
        create(git_repo, "UPPER Case", "main")
    with pytest.raises(WorktreeError):
        create(git_repo, "a--b", "main")


def test_create_missing_source_branch(git_repo: Path) -> None:
    from awb_server.worktree import WorktreeError

    with pytest.raises(WorktreeError):
        create(git_repo, "echo", "no-such-branch")


def test_validate_worktree_name() -> None:
    assert validate_worktree_name("pensive-lederberg") is None
    assert validate_worktree_name("x") is None
    assert validate_worktree_name("") is not None
    assert validate_worktree_name("UPPER") is not None
    assert validate_worktree_name("a/b") is not None
    assert validate_worktree_name("a--b") is not None
    assert validate_worktree_name("x" * 21) is not None
