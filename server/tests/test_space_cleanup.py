"""空间清理的判定与执行：保护名单、清理项目、重新判定、占用跳过、回收站、过期清空、配额不计回收站。

执行脚本用裸 ``sh`` 代替沙箱跑（和 test_operator_fs 一样）；真沙箱里的属主由 lab 用例 C-32 核对。
"""

from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_common import space
from awb_common.node_ops import NodeOpsError
from awb_common.quota import disk as quota
from awb_common.store.types import Operator
from awb_node.space_ops import SpaceOps

pytestmark = pytest.mark.skipif(os.name == "nt", reason="执行脚本是 POSIX sh")

DAY = 86400.0
NOW = time.time()


def _spawn(argv: list[str]) -> subprocess.Popen:
    return subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def _write(root: Path, rel: str, data: str = "x", *, age_days: float = 0) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data)
    if age_days:
        stamp = NOW - age_days * DAY
        os.utime(path, (stamp, stamp))
    return path


def _age_dir(path: Path, age_days: float) -> None:
    stamp = NOW - age_days * DAY
    for dirpath, dirnames, filenames in os.walk(path):
        for name in filenames:
            os.utime(os.path.join(dirpath, name), (stamp, stamp))
    for dirpath, dirnames, filenames in sorted(os.walk(path), key=lambda t: -len(t[0])):
        os.utime(dirpath, (stamp, stamp))


@pytest.fixture
def env(tmp_path: Path):
    root = tmp_path / "operators" / "alice"
    (root / "home").mkdir(parents=True)
    (root / "workspaces").mkdir()
    op = Operator(id="u1", name="alice", display_name="Alice", personal_root=str(root), created_at="", unix_uid=os.getuid())
    proc = tmp_path / "proc"
    proc.mkdir()
    node_ops = SimpleNamespace(
        settings=SimpleNamespace(data_dir=tmp_path),
        store=SimpleNamespace(list_operators=lambda: [op]),
        _operator=lambda params: op,
    )
    ops = SpaceOps(node_ops, spawn_for=lambda _op: _spawn, proc_root=str(proc), now=lambda: NOW)
    return SimpleNamespace(root=root, op=op, ops=ops, proc=proc, tmp=tmp_path)


# ---------------------------------------------------------------------------
# 保护名单、路径校验、类别
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("rel", [
    "", "home", "workspaces", "workspaces/demo", "state", "state/x",
    "home/.xdt-server", "home/.xdt-server/v1/claude-home/projects/p/s.jsonl",
    "home/.xdt-server/v1/codex-home/sessions", "home/.beatrice-trash", "home/.ssh/id_rsa",
    "home/.config", "home/.config/gh/hosts.yml", "workspaces/demo/.claude", "workspaces/demo/sub/.agents/x",
    "home/.codex",
])
def test_protected(rel: str) -> None:
    assert space.is_protected(rel)


@pytest.mark.parametrize("rel", ["home/tmp", "home/tmp/a", "home/.npm/_cacache", "workspaces/demo/node_modules", "home/film"])
def test_not_protected(rel: str) -> None:
    assert not space.is_protected(rel)


@pytest.mark.parametrize("raw", ["/etc/passwd", "home/../../etc", "home/./x", "a\nb", "a\\b"])
def test_invalid_paths_rejected(raw: str) -> None:
    with pytest.raises(space.SpaceError) as exc:
        space.normalize_rel(raw)
    assert exc.value.code == "space_path_invalid"


def test_tags() -> None:
    assert space.tag_of("home/.xdt-server") == "protected"
    assert space.tag_of("home/tmp") == "tmp"
    assert space.tag_of("home/.cache/pip") == "cache"
    assert space.tag_of("workspaces/demo/web/node_modules") == "regenerable"
    assert space.tag_of("workspaces/demo/README.md") == "user"


def test_items_validation() -> None:
    assert space.normalize_items({"tmp_other": {}}) == {"tmp_other": {"days": 3}}
    assert space.normalize_items({"cache_pip": {"days": 9}}) == {"cache_pip": {}}
    for bad in ({}, {"nope": {}}, {"tmp_other": {"days": 0}}, {"tmp_other": {"days": "3"}}):
        with pytest.raises(space.SpaceError):
            space.normalize_items(bad)


# ---------------------------------------------------------------------------
# 清理项目判定
# ---------------------------------------------------------------------------


def test_scan_tmp_by_age(env) -> None:
    _write(env.root, "home/tmp/old.txt", "old", age_days=5)
    _write(env.root, "home/tmp/new.txt", "new")
    old_dir = env.root / "home/tmp/build"
    _write(env.root, "home/tmp/build/a", "aaaa")
    _age_dir(old_dir, 5)
    mixed = env.root / "home/tmp/mixed"
    _write(env.root, "home/tmp/mixed/old", "o")
    _age_dir(mixed, 5)
    _write(env.root, "home/tmp/mixed/fresh", "f")  # 目录里有新文件就整个留着
    scan = space.scan_items(env.root, {"tmp_other": {"days": 3}}, now=NOW)["tmp_other"]
    assert sorted(u.rel for u in scan.units) == ["home/tmp/build", "home/tmp/old.txt"]


def test_scan_claude_task_output_by_session(env) -> None:
    old = env.root / "home/tmp/claude-1000/-proj/sess-old"
    _write(env.root, "home/tmp/claude-1000/-proj/sess-old/tasks/t.output", "x" * 10)
    _age_dir(old, 5)
    _write(env.root, "home/tmp/claude-1000/-proj/sess-new/tasks/t.output", "y")
    scans = space.scan_items(env.root, {"claude_task_output": {"days": 3}, "tmp_other": {"days": 3}}, now=NOW)
    assert [u.rel for u in scans["claude_task_output"].units] == ["home/tmp/claude-1000/-proj/sess-old"]
    assert scans["tmp_other"].units == []  # claude-* 归上一项


def test_scan_core_dumps_need_elf_core_header(env) -> None:
    core = b"\x7fELF\x02\x01\x01" + b"\0" * 9 + (4).to_bytes(2, "little") + b"\0" * 32
    (env.root / "workspaces/demo").mkdir()
    (env.root / "workspaces/demo/core.123").write_bytes(core)
    (env.root / "workspaces/demo/core").write_text("not elf")
    exe = b"\x7fELF\x02\x01\x01" + b"\0" * 9 + (2).to_bytes(2, "little") + b"\0" * 32
    (env.root / "workspaces/demo/core.9").write_bytes(exe)
    (env.root / "home/.xdt-server").mkdir()
    (env.root / "home/.xdt-server/core.1").write_bytes(core)  # 受保护树里的不算
    units = space.scan_items(env.root, {"core_dumps": {}}, now=NOW)["core_dumps"].units
    assert [u.rel for u in units] == ["workspaces/demo/core.123"]


def test_scan_cache_roots(env) -> None:
    _write(env.root, "home/.npm/_cacache/index", "abc")
    _write(env.root, "home/.npm/other", "keep")
    _write(env.root, "home/go/pkg/mod/cache/download/x", "go")
    scans = space.scan_items(env.root, {"cache_npm": {}, "cache_go": {}, "cache_pip": {}}, now=NOW)
    assert [u.rel for u in scans["cache_npm"].units] == ["home/.npm/_cacache"]
    assert [u.rel for u in scans["cache_go"].units] == ["home/go/pkg/mod/cache/download"]
    assert scans["cache_pip"].units == []


def test_scan_workspace_regenerable_only_when_workspace_idle(env) -> None:
    _write(env.root, "workspaces/idle/src/main.py", "print()")
    _write(env.root, "workspaces/idle/web/node_modules/pkg/index.js", "x" * 50)
    _write(env.root, "workspaces/idle/.claude/node_modules/keep", "x")  # 受保护目录里的不进
    _age_dir(env.root / "workspaces/idle", 40)
    _write(env.root, "workspaces/idle/web/node_modules/pkg/fresh.js", "y")  # node_modules 自己新不算工作区在改
    _write(env.root, "workspaces/busy/src/main.py", "print()")
    _write(env.root, "workspaces/busy/.venv/lib/x", "z")
    units = space.scan_items(env.root, {"workspace_regenerable": {"days": 30}}, now=NOW)["workspace_regenerable"].units
    assert [u.rel for u in units] == ["workspaces/idle/web/node_modules"]


# ---------------------------------------------------------------------------
# 执行
# ---------------------------------------------------------------------------


def test_clean_trash_then_restore(env) -> None:
    _write(env.root, "home/tmp/old.txt", "payload", age_days=5)
    _write(env.root, "home/tmp/new.txt", "new")
    result = env.ops.clean({"user_id": "u1", "order_id": "ord1", "mode": "trash", "items": {"tmp_other": {}}})
    assert result["cleaned"] == ["home/tmp/old.txt"] and result["freed_bytes"] == len("payload")
    assert not (env.root / "home/tmp/old.txt").exists() and (env.root / "home/tmp/new.txt").exists()

    [batch] = env.ops.trash_list({"user_id": "u1"})["batches"]
    assert batch["id"] == "ord1" and batch["entries"] == [{"path": "home/tmp/old.txt", "bytes": 7}]
    assert batch["expires_at"] - batch["created_at"] == space.TRASH_TTL_SEC

    restored = env.ops.trash_restore({"user_id": "u1", "batch_id": "ord1"})
    assert restored == {"restored": ["home/tmp/old.txt"], "skipped": []}
    assert (env.root / "home/tmp/old.txt").read_text() == "payload"
    assert env.ops.trash_list({"user_id": "u1"})["batches"] == []


def test_restore_does_not_overwrite(env) -> None:
    _write(env.root, "home/tmp/a", "first", age_days=5)
    _write(env.root, "home/tmp/b", "second", age_days=5)
    env.ops.clean({"user_id": "u1", "order_id": "ord2", "mode": "trash", "items": {"tmp_other": {}}})
    _write(env.root, "home/tmp/a", "newer")
    out = env.ops.trash_restore({"user_id": "u1", "batch_id": "ord2"})
    assert out["restored"] == ["home/tmp/b"]
    assert out["skipped"] == [{"path": "home/tmp/a", "reason": "space_restore_target_exists"}]
    assert (env.root / "home/tmp/a").read_text() == "newer"
    [batch] = env.ops.trash_list({"user_id": "u1"})["batches"]
    assert [e["path"] for e in batch["entries"]] == ["home/tmp/a"]  # 没放回去的还在回收站
    env.ops.trash_purge({"user_id": "u1", "batch_id": "ord2"})
    assert env.ops.trash_list({"user_id": "u1"})["batches"] == []


def test_purge_mode_deletes_readonly_trees(env) -> None:
    _write(env.root, "home/go/pkg/mod/cache/download/m/v1.zip", "zip")
    target = env.root / "home/go/pkg/mod/cache/download/m"
    target.chmod(0o555)
    out = env.ops.clean({"user_id": "u1", "order_id": "ord3", "mode": "purge", "items": {"cache_go": {}}})
    assert out["cleaned"] == ["home/go/pkg/mod/cache/download"]
    assert not (env.root / "home/go/pkg/mod/cache/download").exists()
    assert not (env.root / space.TRASH_DIR).exists()


def test_paths_mode_refuses_protected_symlink_and_missing(env) -> None:
    _write(env.root, "home/.xdt-server/v1/claude-home/projects/p/s.jsonl", "session")
    _write(env.root, "workspaces/demo/sub/.claude/settings.json", "{}")
    _write(env.root, "workspaces/demo/sub/code.py", "x")
    os.symlink(env.root / "home/.xdt-server", env.root / "home/link")
    paths = [
        "home/.xdt-server/v1/claude-home/projects/p/s.jsonl", "workspaces/demo", "workspaces/demo/sub",
        "home/link/v1/claude-home/projects", "home/nothing",
    ]
    out = env.ops.clean({"user_id": "u1", "order_id": "ord4", "mode": "purge", "paths": paths})
    assert out["cleaned"] == []
    assert {s["path"]: s["reason"] for s in out["skipped"]} == {
        "home/.xdt-server/v1/claude-home/projects/p/s.jsonl": "space_path_protected",
        "workspaces/demo": "space_path_protected",
        "workspaces/demo/sub": "space_path_protected",  # 里面有 .claude
        "home/link/v1/claude-home/projects": "space_path_invalid",  # 中间是软链
        "home/nothing": "space_path_missing",
    }
    assert (env.root / "home/.xdt-server/v1/claude-home/projects/p/s.jsonl").exists()
    with pytest.raises(NodeOpsError) as exc:
        env.ops.clean({"user_id": "u1", "order_id": "ord5", "mode": "purge", "paths": ["../x"]})
    assert exc.value.code == "space_path_invalid"


def test_symlink_target_itself_is_removed_not_followed(env) -> None:
    _write(env.root, "workspaces/demo/keep.txt", "keep")
    os.symlink(env.root / "workspaces/demo", env.root / "home/tmp-link")
    out = env.ops.clean({"user_id": "u1", "order_id": "ord6", "mode": "purge", "paths": ["home/tmp-link"]})
    assert out["cleaned"] == ["home/tmp-link"]
    assert (env.root / "workspaces/demo/keep.txt").exists()


def test_open_files_are_skipped(env) -> None:
    held = _write(env.root, "home/tmp/held.log", "busy", age_days=5)
    _write(env.root, "home/tmp/free.log", "free", age_days=5)
    fd_dir = env.proc / "4242" / "fd"
    fd_dir.mkdir(parents=True)
    os.symlink(str(held), fd_dir / "3")
    out = env.ops.clean({"user_id": "u1", "order_id": "ord7", "mode": "purge", "items": {"tmp_other": {}}})
    assert out["cleaned"] == ["home/tmp/free.log"]
    assert out["skipped"] == [{"path": "home/tmp/held.log", "reason": "space_in_use"}]
    assert held.exists()


def test_clean_rejudges_instead_of_trusting_preview(env) -> None:
    _write(env.root, "home/tmp/old.txt", "old", age_days=5)
    preview = space.scan_items(env.root, {"tmp_other": {"days": 3}}, now=NOW)["tmp_other"].view()
    assert preview["paths"] == ["home/tmp/old.txt"]
    _write(env.root, "home/tmp/old.txt", "touched since preview")
    out = env.ops.clean({"user_id": "u1", "order_id": "ord8", "mode": "purge", "items": {"tmp_other": {}}})
    assert out["cleaned"] == [] and (env.root / "home/tmp/old.txt").exists()


def test_purge_expired_drops_old_batches_and_strays(env) -> None:
    trash = env.root / space.TRASH_DIR
    old = trash / space.batch_name("old", NOW - space.TRASH_TTL_SEC - 10)
    fresh = trash / space.batch_name("fresh", NOW - 10)
    stray = trash / "hidden-stuff"
    for d in (old, fresh, stray):
        (d / "items").mkdir(parents=True)
        (d / "items" / "1").write_text("x")
    assert env.ops.purge_expired() == 2
    assert sorted(p.name for p in trash.iterdir()) == [fresh.name]


def test_quota_usage_ignores_trash(env) -> None:
    _write(env.root, "home/tmp/a", "x" * 100)
    _write(env.root, f"{space.TRASH_DIR}/{space.batch_name('o')}/items/1", "y" * 1000)
    assert quota.usage_bytes(env.root) == 100


def test_list_dir_sorted_and_tagged(env) -> None:
    _write(env.root, "home/tmp/big", "x" * 500)
    _write(env.root, "home/.xdt-server/v1/a", "x" * 100)
    _write(env.root, "home/notes.txt", "x" * 10)
    listing = env.ops.list({"user_id": "u1", "path": "home"})
    names = [e["name"] for e in listing["entries"]]
    assert names == ["tmp", ".xdt-server", "notes.txt"]
    tags = {e["name"]: (e["tag"], e["protected"]) for e in listing["entries"]}
    assert tags == {"tmp": ("tmp", False), ".xdt-server": ("protected", True), "notes.txt": ("user", False)}
    node = env.ops.list({"scope": "node", "path": ""})
    assert node["entries"] and all(e["protected"] and e["tag"] == "readonly" for e in node["entries"])
