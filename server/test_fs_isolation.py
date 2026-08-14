#!/usr/bin/env python3
"""Unit tests for FS isolation: symlink escape, special files, archive safety."""

from __future__ import annotations

import os
import sys
import zipfile
from pathlib import Path

_SERVER = Path(__file__).resolve().parent
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.fs import (  # noqa: E402
    FsError,
    fs_delete,
    fs_extract_archive,
    fs_read,
    fs_write,
    fs_write_bytes,
    resolve_under,
)


def _expect(code: str, fn) -> None:
    try:
        fn()
    except FsError as e:
        assert e.code == code, f"expected {code}, got {e.code}: {e.message}"
    else:
        raise AssertionError(f"expected FsError {code}")


def _can_symlink() -> bool:
    # Windows needs developer mode/admin to create symlinks; skip tests there.
    if os.name != "posix":
        return False
    try:
        import tempfile

        with tempfile.TemporaryDirectory() as td:
            p = Path(td)
            (p / "s").symlink_to(p / "d", target_is_directory=False)
        return True
    except OSError:
        return False


def test_symlink_escape_rejected(tmp_path: Path) -> None:
    if not _can_symlink():
        print("  [skip] symlink tests on non-POSIX")
        return
    root = tmp_path / "ws"
    outside = tmp_path / "outside"
    root.mkdir(parents=True)
    outside.mkdir()
    (outside / "secret.txt").write_text("top-secret", encoding="utf-8")
    (root / "link").symlink_to(outside, target_is_directory=True)
    _expect("fs_path_escape", lambda: fs_read(root, "link/secret.txt"))
    _expect("fs_path_escape", lambda: resolve_under(root, "link/secret.txt"))


def test_symlink_file_escape_rejected(tmp_path: Path) -> None:
    if not _can_symlink():
        return
    root = tmp_path / "ws"
    outside = tmp_path / "secret.txt"
    root.mkdir(parents=True)
    outside.write_text("data", encoding="utf-8")
    (root / "link.txt").symlink_to(outside)
    _expect("fs_path_escape", lambda: fs_read(root, "link.txt"))


def test_fifo_rejected(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    fifo = root / "pipe"
    if os.name == "posix":
        os.mkfifo(fifo)
        _expect("fs_special_file", lambda: fs_read(root, "pipe"))
        _expect("fs_special_file", lambda: fs_delete(root, "pipe"))
    else:
        # Windows: no mkfifo; simulate via os.mknod when available or skip.
        print("  [skip] fifo test on non-POSIX")


def test_regular_read_write_ok(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    fs_write(root, "a.txt", "hello")
    assert fs_read(root, "a.txt")["content"] == "hello"
    fs_write_bytes(root, "b.bin", b"\x00\x01")
    assert fs_read(root, "b.bin", as_text=False)["size"] == 2


def test_zip_slip_rejected(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    outside = tmp_path / "evil.txt"
    root.mkdir(parents=True)
    archive = root / "evil.zip"
    outside.write_text("boom", encoding="utf-8")
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("../../evil.txt", "boom")
    _expect("fs_archive_traversal", lambda: fs_extract_archive(root, "evil.zip"))
    assert not outside.read_text(encoding="utf-8") != "boom"


def test_zip_absolute_rejected(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    archive = root / "abs.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("/etc/passwd", "pwned")
    _expect("fs_archive_traversal", lambda: fs_extract_archive(root, "abs.zip"))


def test_zip_normal_extract_ok(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    archive = root / "ok.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("dir/a.txt", "hi")
        zf.writestr("b.txt", "yo")
    res = fs_extract_archive(root, "ok.zip")
    assert res["extracted"] == 2
    assert (root / "dir" / "a.txt").read_text(encoding="utf-8") == "hi"
    assert (root / "b.txt").read_text(encoding="utf-8") == "yo"


def test_zip_extract_with_dest_prefix_and_delete(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    archive = root / ".awb-upload-tmp" / "pack.zip"
    archive.parent.mkdir(parents=True)
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("nested/a.txt", "hi")
        zf.writestr("b.txt", "yo")
        zf.writestr("empty/", "")
    res = fs_extract_archive(
        root,
        ".awb-upload-tmp/pack.zip",
        dest_prefix="docs/MyFolder",
        delete_archive=True,
    )
    assert res["extracted"] >= 2
    assert res["dest_prefix"] == "docs/MyFolder"
    assert res["deleted_archive"] is True
    assert (root / "docs" / "MyFolder" / "nested" / "a.txt").read_text(encoding="utf-8") == "hi"
    assert (root / "docs" / "MyFolder" / "b.txt").read_text(encoding="utf-8") == "yo"
    assert (root / "docs" / "MyFolder" / "empty").is_dir()
    assert not archive.exists()


def main() -> int:
    import tempfile

    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        test_symlink_escape_rejected(base / "t1")
        test_symlink_file_escape_rejected(base / "t2")
        test_fifo_rejected(base / "t3")
        test_regular_read_write_ok(base / "t4")
        test_zip_slip_rejected(base / "t5")
        test_zip_absolute_rejected(base / "t6")
        test_zip_normal_extract_ok(base / "t7")
        test_zip_extract_with_dest_prefix_and_delete(base / "t8")
    print("FS_ISOLATION_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
