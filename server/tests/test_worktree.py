"""worktree.py 生命周期单元测试 — 用临时 git 仓库验证 detect/branches/suggest/create/remove。"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from awb_node.workspace.worktree import (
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
    assert info["current_branch"] == "beatrice/alpha"


def test_list_branches_after_create(git_repo: Path) -> None:
    create(git_repo, "bravo", "main")
    res = list_branches(git_repo)
    assert "beatrice/bravo" in res["branches"]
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
    assert meta["branch"] == "beatrice/delta"
    assert wt.parent.name == ".beatrice-worktrees"
    assert meta["rel"] == ".beatrice-worktrees/delta"
    assert (wt / "README.md").exists()

    removed = remove(git_repo, "delta")
    assert removed is True
    assert not wt.exists()
    # 分支保留(与桌面口径一致: 只删目录, 不带 -D)。
    branches = list_branches(git_repo)["branches"]
    assert "beatrice/delta" in branches


def test_create_hands_managed_dir_to_operator_before_git(git_repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """root 建的 .beatrice-worktrees 要先交给 operator，否则降权的 git worktree add 建不了子目录。"""
    import awb_node.workspace.worktree as wtmod

    events: list[tuple[str, object]] = []
    real_git = wtmod._git

    def fake_chown(path: Path, *, uid: int | None, gid: int | None, mode: int | None = None) -> None:
        events.append(("chown", (Path(path).name, uid, gid)))

    def fake_git(root: Path, *args: str, uid: int | None, gid: int | None, timeout: int = 60):
        if args[:2] == ("worktree", "add"):
            events.append(("git", uid))
        return real_git(root, *args, uid=None, gid=None, timeout=timeout)

    monkeypatch.setattr(wtmod, "chown_path_to_operator", fake_chown)
    monkeypatch.setattr(wtmod, "chown_tree_to_operator", lambda *a, **k: None)
    monkeypatch.setattr(wtmod, "_git", fake_git)
    wtmod.create(git_repo, "echo", "main", uid=4242, gid=4242)
    assert events[:2] == [("chown", (".beatrice-worktrees", 4242, 4242)), ("git", 4242)]


def _legacy_worktree(repo: Path, name: str) -> Path:
    """改名前建在 .cindy-worktrees 下的托管 worktree。"""
    wt = repo / ".cindy-worktrees" / name
    subprocess.run(
        ["git", "worktree", "add", "-b", f"beatrice/{name}", str(wt), "main"],
        cwd=repo,
        check=True,
        capture_output=True,
    )
    return wt


def test_legacy_worktree_dir_still_removable(git_repo: Path) -> None:
    from awb_node.workspace.worktree import WorktreeError

    wt = _legacy_worktree(git_repo, "golf")
    # 按新目录找不到它；必须带上它实际所在的旧目录。
    assert remove(git_repo, "golf") is True
    assert wt.exists()
    assert remove(git_repo, "golf", dir_name=".cindy-worktrees") is True
    assert not wt.exists()
    with pytest.raises(WorktreeError):
        remove(git_repo, "golf", dir_name="elsewhere")


def test_suggest_name_skips_legacy_dir_names(git_repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import awb_node.workspace.worktree as wtmod

    (git_repo / ".cindy-worktrees" / "pensive-lederberg").mkdir(parents=True)
    assert "pensive-lederberg" in wtmod._taken_names(git_repo, uid=None, gid=None)
    assert suggest_name(git_repo) != "pensive-lederberg"


def test_list_branches_in_worktree_reports_its_own_checkout(git_repo: Path) -> None:
    meta = create(git_repo, "hotel", "main")
    assert list_branches(Path(meta["path"]))["current"] == "beatrice/hotel"
    assert list_branches(git_repo)["current"] == "main"


def test_create_invalid_name(git_repo: Path) -> None:
    from awb_node.workspace.worktree import WorktreeError

    with pytest.raises(WorktreeError):
        create(git_repo, "../evil", "main")
    with pytest.raises(WorktreeError):
        create(git_repo, "UPPER Case", "main")
    with pytest.raises(WorktreeError):
        create(git_repo, "a--b", "main")


def test_create_missing_source_branch(git_repo: Path) -> None:
    from awb_node.workspace.worktree import WorktreeError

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
