"""节点上共享文件夹的同步（awb_node/team/shared_folder.py + shared_folder_worker.py）：拉取、传回、冲突时三方合并或
另存副本、忽略的文件、软链、老目录头一回、上次没传上去的下次补传。控制面换成内存里的假实现（同样的基线规则）。"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest

from awb_node.team import shared_folder
from awb_node.team.runner import CPError

RID = "tpr_1"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class FakeCP:
    """控制面的共享文件夹：路径 → 内容。PUT / DELETE 带 base，对不上回 409（和 project_files.write_file 一样）。"""

    def __init__(self, files: dict[str, bytes] | None = None) -> None:
        self.files = dict(files or {})
        self.dirs: list[str] = []
        self.puts: list[tuple[str, str]] = []
        self.fail_puts = False

    @staticmethod
    def _args(path: str) -> dict[str, str]:
        return {k: v[0] for k, v in parse_qs(urlsplit(path).query).items()}

    def get_json(self, path: str) -> dict:
        files = [{"path": p, "kind": "file", "sha256": sha(d), "size_bytes": len(d)} for p, d in sorted(self.files.items())]
        return {"files": files + [{"path": d, "kind": "dir", "sha256": "", "size_bytes": 0} for d in self.dirs]}

    def get_bytes(self, path: str) -> bytes:
        return self.files[self._args(path)["path"]]

    def _check(self, where: str, base: str) -> None:
        current = sha(self.files[where]) if where in self.files else ""
        if current != ("" if base == "none" else base):
            raise CPError("conflict", "team_project_file_conflict", 409, {"sha256": current})

    def put_bytes(self, path: str, data: bytes) -> dict:
        if self.fail_puts:
            raise CPError("control plane unreachable", "cp_unreachable")
        a = self._args(path)
        self._check(a["path"], a["base"])
        self.files[a["path"]] = data
        self.puts.append((a["path"], a.get("conflict_of", "")))
        return {}

    def delete(self, path: str) -> dict:
        a = self._args(path)
        self._check(a["path"], a["base"])
        del self.files[a["path"]]
        return {}


@pytest.fixture
def env(tmp_path: Path) -> SimpleNamespace:
    ws = tmp_path / "ws"
    ws.mkdir()
    payload = {"run_id": "trun_1", "employee": {"name": "Eve"},
               "workspace": {"type": "shared", "resource_id": RID, "workspace": "tp-a-b"}}
    return SimpleNamespace(settings=SimpleNamespace(data_dir=tmp_path / "data"), ws=ws, payload=payload,
                           op=SimpleNamespace(unix_uid=None, unix_gid=None))


def files(ws: Path) -> dict[str, bytes]:
    return {p.relative_to(ws).as_posix(): p.read_bytes() for p in sorted(ws.rglob("*")) if p.is_file()}


def pull(env, cp):  # noqa: ANN001, ANN201
    return shared_folder.pull(env.settings, cp, env.op, env.payload, env.ws)


def push(env, cp, shared):  # noqa: ANN001, ANN201
    return shared_folder.push(env.settings, cp, env.op, env.payload, env.ws, shared)


def test_pull_then_push_adds_changes_and_deletes(env: SimpleNamespace) -> None:
    cp = FakeCP({"a.md": b"one\n", "docs/b.txt": b"b", "old.txt": b"x"})
    cp.dirs = ["empty"]
    shared = pull(env, cp)
    assert files(env.ws) == {"a.md": b"one\n", "docs/b.txt": b"b", "old.txt": b"x"} and (env.ws / "empty").is_dir()
    # 别人删掉的文件，下次拉取时工位里也没了
    cp.files["gone.txt"] = b"g"
    shared = pull(env, cp)
    del cp.files["gone.txt"]
    shared = pull(env, cp)
    assert not (env.ws / "gone.txt").exists()
    (env.ws / "a.md").write_text("two\n")
    (env.ws / "new" ).mkdir()
    (env.ws / "new" / "c.csv").write_text("1,2")
    (env.ws / "old.txt").unlink()
    result = push(env, cp, shared)
    assert result == {"ok": True, "applied": 3, "merged": 0, "copies": [], "skipped": []}
    assert cp.files == {"a.md": b"two\n", "docs/b.txt": b"b", "new/c.csv": b"1,2"}
    # 没改什么就什么都不传
    cp.puts.clear()
    assert push(env, cp, pull(env, cp))["applied"] == 0 and cp.puts == []


def test_conflicting_text_is_merged_and_the_rest_saved_as_copies(env: SimpleNamespace) -> None:
    base = b"line1\nline2\nline3\nline4\nline5\n"
    cp = FakeCP({"notes.md": base, "plan.md": b"v1\n", "sheet.xlsx": b"\x00bin1"})
    shared = pull(env, cp)
    # 别人在这次运行期间改了三份文件
    cp.files["notes.md"] = base.replace(b"line5", b"LINE5 by Bo")
    cp.files["plan.md"] = b"v2 by Bo\n"
    cp.files["sheet.xlsx"] = b"\x00bin2"
    (env.ws / "notes.md").write_bytes(base.replace(b"line1", b"LINE1 by Eve"))
    (env.ws / "plan.md").write_bytes(b"v2 by Eve\n")
    (env.ws / "sheet.xlsx").write_bytes(b"\x00bin3")
    result = push(env, cp, shared)
    assert result["ok"] and result["merged"] == 1 and result["applied"] == 0
    assert cp.files["notes.md"] == b"LINE1 by Eve\nline2\nline3\nline4\nLINE5 by Bo\n"
    assert cp.files["plan.md"] == b"v2 by Bo\n" and cp.files["plan（Eve 的版本）.md"] == b"v2 by Eve\n"
    assert cp.files["sheet.xlsx"] == b"\x00bin2" and cp.files["sheet（Eve 的版本）.xlsx"] == b"\x00bin3"
    assert sorted(c["copy"] for c in result["copies"]) == ["plan（Eve 的版本）.md", "sheet（Eve 的版本）.xlsx"]
    assert ("plan（Eve 的版本）.md", "plan.md") in cp.puts
    # 第二个副本不覆盖第一个
    shared = pull(env, cp)
    cp.files["plan.md"] = b"v3 by Bo\n"
    (env.ws / "plan.md").write_bytes(b"v3 by Eve\n")
    assert push(env, cp, shared)["copies"] == [{"path": "plan.md", "copy": "plan（Eve 的版本 2）.md"}]


def test_others_change_wins_over_my_delete(env: SimpleNamespace) -> None:
    cp = FakeCP({"a.txt": b"1"})
    shared = pull(env, cp)
    cp.files["a.txt"] = b"2"
    (env.ws / "a.txt").unlink()
    result = push(env, cp, shared)
    assert cp.files == {"a.txt": b"2"} and result["skipped"] == [{"path": "a.txt", "reason": "changed_by_others"}]
    pull(env, cp)
    assert files(env.ws) == {"a.txt": b"2"}


def test_ignored_files_and_symlinks_are_not_uploaded(env: SimpleNamespace, tmp_path: Path) -> None:
    cp = FakeCP()
    shared = pull(env, cp)
    secret = tmp_path / "secret.txt"
    secret.write_text("root only")
    (env.ws / "link.txt").symlink_to(secret)
    (env.ws / "dirlink").symlink_to(tmp_path)
    for rel in ("node_modules/x.js", ".git/config", "~$book.xlsx", ".~lock.a.odt#", "__pycache__/a.pyc", "ok.txt"):
        (env.ws / rel).parent.mkdir(parents=True, exist_ok=True)
        (env.ws / rel).write_text("x")
    result = push(env, cp, shared)
    assert cp.files == {"ok.txt": b"x"} and result["applied"] == 1


def test_old_directory_without_a_base_uploads_its_files_once(env: SimpleNamespace) -> None:
    """老目录资源头一回：没有基线，工位里的文件按新增传；共享文件夹里同名不同内容的另存副本。"""
    cp = FakeCP({"rtl/top.v": b"module top;\n"})
    (env.ws / "rtl").mkdir()
    (env.ws / "rtl" / "top.v").write_text("module top;\n")
    (env.ws / "mine.txt").write_text("only here")
    (env.ws / "readme.md").write_text("edited")
    cp.files["readme.md"] = b"seeded"
    pull(env, cp)
    assert cp.files["mine.txt"] == b"only here" and cp.files["readme（Eve 的版本）.md"] == b"edited"
    assert files(env.ws) == cp.files
    cp.puts.clear()
    pull(env, cp)
    assert cp.puts == []


def test_changes_that_failed_to_upload_are_sent_on_the_next_run(env: SimpleNamespace) -> None:
    cp = FakeCP({"a.txt": b"1"})
    shared = pull(env, cp)
    (env.ws / "a.txt").write_text("2")
    cp.fail_puts = True
    result = push(env, cp, shared)
    assert not result["ok"] and "a.txt" in result["error"] and cp.files["a.txt"] == b"1"
    cp.fail_puts = False
    pull(env, cp)
    assert cp.files["a.txt"] == b"2" and files(env.ws) == {"a.txt": b"2"}


def test_a_reset_workspace_does_not_delete_the_shared_folder(env: SimpleNamespace) -> None:
    """工位被回收后重建是空的：开始时不能把「本地没有」当成删除传上去。"""
    cp = FakeCP({"a.txt": b"1", "b.txt": b"2"})
    pull(env, cp)
    for p in env.ws.iterdir():
        p.unlink()
    pull(env, cp)
    assert cp.files == {"a.txt": b"1", "b.txt": b"2"} and files(env.ws) == cp.files


def test_worker_rejects_escaping_paths(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    import io
    import tarfile

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for name in ("../escaped.txt", "/abs.txt", "ok/fine.txt"):
            info = tarfile.TarInfo(name)
            info.size = 1
            tar.addfile(info, io.BytesIO(b"x"))
    done = subprocess.run(["python3", "-I", str(shared_folder.WORKER), "write", str(ws)], input=buf.getvalue(),
                          capture_output=True, check=True)
    assert json.loads(done.stdout) == {"written": 2}
    assert not (tmp_path / "escaped.txt").exists() and not Path("/abs.txt").exists()
    assert (ws / "ok" / "fine.txt").read_text() == "x" and (ws / "abs.txt").exists()


@pytest.mark.skipif(os.name == "nt" or os.geteuid() != 0, reason="root 写入后交给 operator 的属主只能以 root 验")
def test_root_pulled_files_are_owned_and_writable_by_operator(env: SimpleNamespace) -> None:
    import shutil
    import tempfile

    uid = gid = 54321
    # pytest 的临时目录是 root 0700，operator 进不去；换一个 operator 走得到的工位（生产里工位在 operator 自己的目录下）
    base = Path(tempfile.mkdtemp(dir="/tmp"))
    try:
        os.chmod(base, 0o755)
        env.ws = base / "ws"
        env.ws.mkdir()
        os.chown(env.ws, uid, gid)
        env.op = SimpleNamespace(unix_uid=uid, unix_gid=gid)
        pull(env, FakeCP({"dir/f.txt": b"x"}))
        for p in (env.ws / "dir", env.ws / "dir" / "f.txt"):
            st = p.stat()
            assert (st.st_uid, st.st_gid) == (uid, gid), p

        def as_operator() -> None:
            os.setgid(gid)
            os.setuid(uid)

        probe = "cat dir/f.txt && echo y >> dir/f.txt && touch dir/new"
        r = subprocess.run(["sh", "-c", probe], cwd=env.ws, preexec_fn=as_operator, capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
    finally:
        shutil.rmtree(base, ignore_errors=True)


def test_failed_catch_up_upload_leaves_workspace_and_base_untouched(env: SimpleNamespace) -> None:
    """运行开始补传失败（配额满、PUT 一直失败）：不能再按共享端覆盖 / 删除工位，这些改动只在工位里有。"""
    cp = FakeCP({"a.txt": b"1"})
    pull(env, cp)
    (env.ws / "a.txt").write_text("mine")
    (env.ws / "new.txt").write_text("draft")
    cp.fail_puts = True
    with pytest.raises(shared_folder.SyncError):
        pull(env, cp)
    assert files(env.ws) == {"a.txt": b"mine", "new.txt": b"draft"} and cp.files == {"a.txt": b"1"}
    cp.fail_puts = False  # 下一次能传了：照常补传，基线没被错误推进
    pull(env, cp)
    assert cp.files == {"a.txt": b"mine", "new.txt": b"draft"} and files(env.ws) == cp.files


def test_synced_file_turned_into_symlink_is_not_deleted_upstream(env: SimpleNamespace, tmp_path: Path) -> None:
    """同步过的文件这次扫描读不到（换成软链）：不是用户删了，共享端的不删，下次开始也不拿共享端的覆盖它。"""
    cp = FakeCP({"a.txt": b"1", "b.txt": b"2"})
    shared = pull(env, cp)
    (tmp_path / "other").write_text("x")
    (env.ws / "a.txt").unlink()
    (env.ws / "a.txt").symlink_to(tmp_path / "other")
    result = push(env, cp, shared)
    assert cp.files == {"a.txt": b"1", "b.txt": b"2"} and result["applied"] == 0
    assert {"path": "a.txt", "reason": "link"} in result["skipped"]
    pull(env, cp)
    assert (env.ws / "a.txt").is_symlink()


def test_too_large_file_is_neither_deleted_upstream_nor_overwritten(env: SimpleNamespace,
                                                                   monkeypatch: pytest.MonkeyPatch) -> None:
    """同步过的小文件涨过 512MiB：扫描跳过它，push 不删共享端那份，pull 也不拿旧版覆盖本地的大文件。"""
    cp = FakeCP({"big.bin": b"small", "c.txt": b"c"})
    shared = pull(env, cp)
    (env.ws / "big.bin").write_bytes(b"now huge")
    real = shared_folder.scan

    def scan(op, ws, known):  # noqa: ANN001, ANN202
        found = real(op, ws, known)
        found["files"].pop("big.bin", None)
        found["skipped"].append({"path": "big.bin", "reason": "too_large"})
        return found

    monkeypatch.setattr(shared_folder, "scan", scan)
    result = push(env, cp, shared)
    assert cp.files["big.bin"] == b"small" and result["ok"]
    pull(env, cp)
    assert (env.ws / "big.bin").read_bytes() == b"now huge"


def test_content_changed_between_manifest_and_fetch_is_cached_under_its_real_hash(env: SimpleNamespace) -> None:
    """拿清单和取内容之间别人改了：缓存只按真实哈希存，基线记写进工位的那份。"""
    cp = FakeCP({"a.txt": b"v1"})
    old_sha = sha(b"v1")
    real_get = cp.get_bytes

    def racing(path: str) -> bytes:
        cp.files["a.txt"] = b"v2"  # 清单是 v1，取的时候已经是 v2
        return real_get(path)

    cp.get_bytes = racing  # type: ignore[method-assign]
    pull(env, cp)
    assert files(env.ws) == {"a.txt": b"v2"}
    assert shared_folder.cache_get(env.settings, old_sha) is None
    assert shared_folder.cache_get(env.settings, sha(b"v2")) == b"v2"
    cp.get_bytes = real_get  # type: ignore[method-assign]
    cp.puts.clear()
    assert push(env, cp, pull(env, cp))["applied"] == 0 and cp.puts == []  # 基线对：不会把 v2 当成本地改动再传


def test_poisoned_cache_entry_is_dropped(env: SimpleNamespace) -> None:
    """旧版本按旧哈希存进去的错内容：读的时候对不上就删掉、当没命中。"""
    path = shared_folder._cache_dir(env.settings) / sha(b"v1")  # noqa: SLF001
    path.write_bytes(b"v2")
    assert shared_folder.cache_get(env.settings, sha(b"v1")) is None and not path.exists()
