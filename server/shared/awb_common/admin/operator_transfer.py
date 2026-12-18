"""账号跨节点迁移：按清单比对、只传差异，把 operator 的落盘数据同步到目标节点。

这一层负责文件树，账本行交给 ``store/transfer.py``。两件事必须同时做对，少一半
会静默坏掉：只搬文件不搬行 → 侧栏空空；只搬行不搬文件 → 会话点进去没内容。

**一轮同步**（控制面逐段转发，节点之间不直连）：

1. 源节点 :meth:`OperatorTransfer.manifest_chunks` 吐出清单：每个条目的路径、类型、
   大小、修改时间、权限、软链目标。
2. 目标节点 :meth:`OperatorTransfer.plan` 拿清单比对暂存树：目录和软链当场建好，
   源上已没有的条目删掉，内容不同的普通文件记进 need 清单。
3. 源节点 :meth:`OperatorTransfer.export_chunks` 按 need 清单流式吐出文件内容
   （最后一轮顺带账本行），帧格式见下。
4. 目标节点 :meth:`OperatorTransfer.stage` 边收边写进暂存树，属主、权限、修改时间
   当场落好，不再事后整棵 chown。

预拷贝时用户照常在用，可以跑多轮；冻结后再跑一轮补齐增量，然后
:meth:`OperatorTransfer.commit` 把暂存树改名落位、导入账本行。暂存树放在
``operators_root/.awb-migrate/<user_id>/``，与账号目录同盘，落位是改名不是复制；
失败时保留，下次重试只补缺的部分。

文件比对看「大小 + 纳秒修改时间 + 权限」。目标写入的修改时间取自清单而不是读到
的内容：预拷贝中途被改过的文件，内容和清单时间对不上，下一轮必然重传。冻结后的
最后一轮没人再写，两边一致。

搬什么：``personal_root`` 下的 ``home/``、``workspaces/``，以及 ``state/`` 里的用户数据
（``_STATE_KEEP`` 列的那几项）。数字员工还搬共享 HOME、私聊发布文件、
隔离运行目录和已发布的 Git 快照。**不搬**运行态（``state/{ccmgr,tmux-logs}``、codex 的
socket、``home/tmp/``）、套接字/管道这类特殊文件，和派生凭据（``codex-home/auth.json``）——后者由目标节点按平台订阅
重新派生；搬过去等于复制认证目录，违反隔离不变量第 13 条。硬链按普通文件各传一份。

注意 ``home/.xdt-server/v1/claude-home/projects``（Claude transcript）与
``codex-home/{sessions,archived_sessions}``（Codex rollout）**必须搬**：那正是续聊
要用的东西。这两个 home 目录只能按文件排除凭据，不能整棵不要。

``codex-home/config.toml`` **要搬**：它现在不装凭证（provider 锁走 spawn 时的 ``-c``），
装的是用户自己的东西——装了哪些 codex 插件、信任了哪些 hook、信过哪些项目目录。不搬
的表现是迁移完插件全没了，而且是静默的（文件在、启用条目不在）。与
``~/.claude/settings.json`` 同等对待。

**源节点读用户目录时一律不跟软链**（``os.fwalk`` + 逐级 ``O_NOFOLLOW``）：预拷贝期间
用户在线，能把某个目录换成指向 ``/etc`` 的软链，跟进去就等于以 root 身份替用户读
系统文件。

帧格式（export → stage）：每帧一行 JSON 头，后跟头里声明的字节数。

- ``{"f": rel, "n": size}`` + 文件内容
- ``{"rows": n, "counts": {...}, "root": 源 personal_root}`` + 账本行 JSON（只在最后一轮）
- ``{"end": true, "files": k, "bytes": b, "sha256": hex}``：结尾，摘要覆盖全部文件内容
"""

from __future__ import annotations

import errno
import hashlib
import json
import logging
import os
import re
import shutil
import stat
import sqlite3
import time
import uuid
from collections import Counter, deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from itertools import chain
from pathlib import Path
from typing import Any, BinaryIO, Iterable, Iterator

import orjson

from awb_common import json_codec
from awb_common.ownership import (
    chown_fd_to_operator, chown_path_to_operator, open_operator_dir, remove_operator_entry,
)
from awb_common.store.transfer import TransferError
from awb_common.team_runtime import (
    CHAT_FILES_ROOT, EMPLOYEE_SHARED_HOME, employee_published_root, employee_runtime_root, employee_turn_patches_root,
)

log = logging.getLogger("awb.node-ops.transfer")

PROTOCOL_VERSION = 4
DISK_HEADROOM_BYTES = 1024**3
LARGE_ENTRY_COUNT = 100_000
MIGRATION_RESERVE_ENTRIES = 3

# 独立放进暂存树，落位时只替换 tmp/chats，保留 tmp 下其余运行态。
_CHAT_FILES = "team-chat-files"
_TURN_PATCHES = "team-turn-patches"
_PATCH_FILENAME = re.compile(r"[a-f0-9]{64}\.json")
_TEAM_PERSONAL_TOPS = frozenset({EMPLOYEE_SHARED_HOME, _CHAT_FILES})
_TRANSFER_TOPS = _TEAM_PERSONAL_TOPS | {"home", "workspaces", "state", "team-runtime", "team-git-published", _TURN_PATCHES}

#: 暂存根目录名，放在 operators_root 下（与账号目录同盘，落位靠改名）。
STAGING_DIRNAME = ".awb-migrate"

#: 归档里 home 下的排除项（相对 personal_root 的 posix 路径）。运行态 tmp，以及
#: 由平台在目标节点重新派生的 codex 凭证文件。
#:
#: ``codex-home/config.toml`` **不在这里**：它不再是平台生成的文件，而是用户/agent
#: 自己的配置（插件启用、hook 信任、信任项目），是用户数据，必须跟着人走。
_HOME_EXCLUDES = frozenset(
    {
        "home/tmp",
        "home/.xdt-server/v1/codex-home/auth.json",
    }
)

#: ``state`` 下要搬的用户数据：会话到 SSH 主机的绑定、Codex 智能子代理开关、Beatrice
#: 记忆（``maker-memory`` 里的全文索引 fts.db 也跟着搬，到了目标节点打开时会重建）。cc-mgr /
#: codex / tmux 的运行态 socket、日志都不搬——目标节点重建即可。落盘时逐项整体替换，
#: 迁回曾经待过的节点也不会残留上次的旧绑定。
_STATE_KEEP = (
    "state/ssh/targets",
    "state/codex/smart-subagent.json",
    "state/maker-memory",
)

_CHUNK = 1024 * 1024
#: 头行上限：路径再长也到不了这个数，超了说明流坏了。
_MAX_HEADER = 64 * 1024
_TMP_PREFIX = ".awb-tmp-"
_INVENTORY_LIMIT = 65_536
_INVENTORY_BATCH = 2048
_CAPACITY_RECHECK_BYTES = 64 * 1024**2
_CAPACITY_RECHECK_FILES = 2048


def migration_capacity(path: str | Path) -> dict[str, int | None]:
    statfs = os.statvfs(path)
    return {
        "free_bytes": statfs.f_bavail * statfs.f_frsize,
        "free_entries": statfs.f_favail if statfs.f_files > 0 and statfs.f_favail >= 0 else None,
        "block_size": statfs.f_frsize,
    }


def capacity_blockers(capacity: dict[str, Any], allocated_bytes: int, entries: int) -> list[str]:
    blockers = []
    if capacity["free_bytes"] < allocated_bytes + DISK_HEADROOM_BYTES:
        blockers.append("target_disk_insufficient")
    if capacity["free_entries"] is not None and capacity["free_entries"] < entries:
        blockers.append("target_inodes_insufficient")
    return blockers


def _allocated(size: int, block_size: int) -> int:
    return (size + block_size - 1) // block_size * block_size


def _require_capacity(capacity: dict[str, Any], allocated_bytes: int, entries: int) -> None:
    blockers = capacity_blockers(capacity, allocated_bytes, entries)
    if blockers:
        raise TransferError(blockers[0], blockers[0])


class _ManifestInventory:
    """迁移小目录时用内存，大目录把精确路径索引移到暂存盘。"""

    def __init__(self, stage: Path) -> None:
        self.path = stage / "manifest-index.sqlite"
        self.pending: set[str] = set()
        self.db: sqlite3.Connection | None = None

    def __enter__(self):
        self.path.unlink(missing_ok=True)
        return self

    def __exit__(self, *_error):
        if self.db is not None:
            self.db.close()
        self.path.unlink(missing_ok=True)

    def add(self, path: str) -> None:
        self.pending.add(path)
        if self.db is None and len(self.pending) >= _INVENTORY_LIMIT:
            self.db = sqlite3.connect(self.path)
            # 索引仅用于本轮，不需要日志或崩溃恢复。
            self.db.execute("PRAGMA journal_mode=OFF")
            self.db.execute("PRAGMA synchronous=OFF")
            self.db.execute("CREATE TABLE paths (name BLOB PRIMARY KEY) WITHOUT ROWID")
        if self.db is not None and len(self.pending) >= _INVENTORY_BATCH:
            self._flush()

    def _flush(self) -> None:
        assert self.db is not None
        rows = ((os.fsencode(path),) for path in sorted(self.pending))
        self.db.executemany("INSERT OR IGNORE INTO paths VALUES (?)", rows)
        self.pending.clear()

    def __len__(self) -> int:
        if self.db is None:
            return len(self.pending)
        self._flush()
        return self.db.total_changes

    def stale(self, prefix: str, names: list[str]) -> Iterator[str]:
        if self.db is None:
            yield from (name for name in names if prefix + name not in self.pending)
            return
        # 分块查询，避免每个文件一次 SQL 调用，超大目录也只保留当前块的结果。
        for start in range(0, len(names), 256):
            batch = names[start:start + 256]
            paths = [os.fsencode(prefix + name) for name in batch]
            marks = ",".join("?" for _ in paths)
            found = {row[0] for row in self.db.execute(f"SELECT name FROM paths WHERE name IN ({marks})", paths)}
            for name, path in zip(batch, paths):
                if path not in found:
                    yield name


def frame_header(obj: dict[str, Any]) -> bytes:
    return json_codec.dump_bytes(obj) + b"\n"


def _excluded(rel_posix: str) -> bool:
    if rel_posix.startswith("team-git-published/"):
        parts = rel_posix.split("/")
        if parts[1] not in {"views", "snapshots"} or any(part.startswith(".") for part in parts[1:]):
            return True
        return len(parts) > 3 and parts[1] == "views" and parts[3:] != ["binding.json"]
    if rel_posix == "team-runtime/git-transport" or rel_posix.startswith("team-runtime/git-transport/"):
        return True
    if rel_posix.startswith("team-runtime/"):
        parts = rel_posix.split("/", 2)
        if len(parts) == 3:
            rel_posix = parts[2]
    if rel_posix.startswith(f"{EMPLOYEE_SHARED_HOME}/"):
        rel_posix = "home/" + rel_posix.split("/", 1)[1]
    if rel_posix in _HOME_EXCLUDES:
        return True
    return any(rel_posix.startswith(item + "/") for item in _HOME_EXCLUDES)


def _safe_rel(rel: Any) -> str:
    """清单、need 和数据帧只接受迁移范围内的相对路径。"""
    if not isinstance(rel, str) or not rel or "\x00" in rel or rel.startswith("/"):
        raise TransferError(f"unsafe path: {rel!r}", "transfer_unsafe_member")
    parts = rel.split("/")
    if any(part in ("", ".", "..") for part in parts) or parts[0] not in _TRANSFER_TOPS:
        raise TransferError(f"unsafe path: {rel!r}", "transfer_unsafe_member")
    return rel


def _entry(rel: str, st: os.stat_result, link: str = "") -> list[Any]:
    if stat.S_ISDIR(st.st_mode):
        kind = "d"
    elif stat.S_ISLNK(st.st_mode):
        kind = "l"
    else:
        kind = "f"
    size = st.st_size if kind == "f" else 0
    return [rel, kind, size, st.st_mtime_ns, stat.S_IMODE(st.st_mode) & 0o777, link]


def iter_entries(personal_root: Path, *, team_root: Path | None = None, published: Path | None = None,
                 patches: Path | None = None, ordered: bool = True) -> Iterator[list[Any]]:
    """按「父目录先于内容、同级按名字排序」列出要搬的条目（不跟软链）。

    只收目录、普通文件、软链。套接字、管道、设备是运行态，搬过去也用不了。
    """

    def walk(top_rel: str, top: Path | None = None, *, parent_fd: int | None = None) -> Iterator[list[Any]]:
        top = top if top is not None else personal_root / top_rel
        try:
            top_st = os.lstat(top, dir_fd=parent_fd)
        except OSError:
            return
        if not stat.S_ISDIR(top_st.st_mode):
            return
        yield _entry(top_rel, top_st)
        for dirpath, dirnames, filenames, dirfd in os.fwalk(top, follow_symlinks=False, dir_fd=parent_fd):
            rel_dir = (Path(top_rel) / Path(dirpath).relative_to(top)).as_posix()
            keep: list[str] = []
            names = chain(dirnames, filenames)
            for name in (sorted(names) if ordered else names):
                rel = f"{rel_dir}/{name}"
                if _excluded(rel):
                    continue
                try:
                    st = os.stat(name, dir_fd=dirfd, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                if stat.S_ISLNK(st.st_mode):
                    try:
                        link = os.readlink(name, dir_fd=dirfd)
                    except FileNotFoundError:
                        continue
                    yield _entry(rel, st, link)
                elif stat.S_ISDIR(st.st_mode):
                    yield _entry(rel, st)
                    keep.append(name)
                elif stat.S_ISREG(st.st_mode):
                    yield _entry(rel, st)
            # fwalk 只按这里留下的名字往下走；软链目录不在 dirnames 之外的分支里。
            dirnames[:] = keep

    yield from walk("home")
    yield from walk("workspaces")
    if team_root is not None:
        yield from walk(EMPLOYEE_SHARED_HOME)
        try:
            tmp_fd = open_operator_dir(personal_root, CHAT_FILES_ROOT.parts[:-1], uid=None, gid=None, create=False)
        except FileNotFoundError:
            pass
        else:
            try:
                yield from walk(_CHAT_FILES, Path(CHAT_FILES_ROOT.name), parent_fd=tmp_fd)
            finally:
                os.close(tmp_fd)
        yield from walk("team-runtime", team_root)
    if published is not None:
        yield from walk("team-git-published", published)

    if patches is not None and patches.is_dir() and not patches.is_symlink():
        yield _entry(_TURN_PATCHES, patches.lstat())
        for path in (sorted(patches.iterdir()) if ordered else patches.iterdir()):
            if _PATCH_FILENAME.fullmatch(path.name):
                info = path.lstat()
                if stat.S_ISREG(info.st_mode):
                    yield _entry(f"{_TURN_PATCHES}/{path.name}", info)

    emitted: set[str] = set()
    for rel in _STATE_KEEP:
        path = personal_root / rel
        try:
            st = os.lstat(path)
        except OSError:
            continue
        # 中间目录（state、state/ssh）也要进清单，目标侧才有父目录可放、删除时不误删。
        parts = rel.split("/")
        for depth in range(1, len(parts)):
            ancestor = "/".join(parts[:depth])
            if ancestor in emitted:
                continue
            try:
                ancestor_st = os.lstat(personal_root / ancestor)
            except OSError:
                break
            if not stat.S_ISDIR(ancestor_st.st_mode):
                break
            emitted.add(ancestor)
            yield _entry(ancestor, ancestor_st)
        else:
            if stat.S_ISDIR(st.st_mode):
                yield from walk(rel)
            elif stat.S_ISREG(st.st_mode):
                yield _entry(rel, st)
            elif stat.S_ISLNK(st.st_mode):
                try:
                    yield _entry(rel, st, os.readlink(path))
                except OSError:
                    pass


class _DirectoryHandle:
    """仅在同一批连续的兄弟文件间复用目录，换目录或退出时关闭。"""

    def __init__(self) -> None:
        self.fd = -1
        self.root: Path | None = None
        self.parent: str | None = None

    def close(self) -> None:
        if self.fd >= 0:
            os.close(self.fd)
            self.fd = -1

    def open_parent(self, root: Path, rel: str) -> tuple[int, str]:
        parent, _, name = rel.rpartition("/")
        if self.fd < 0 or root != self.root or parent != self.parent:
            self.close()
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            fd = os.open(root, flags)
            try:
                if parent:
                    for part in parent.split("/"):
                        child = os.open(part, flags, dir_fd=fd)
                        os.close(fd)
                        fd = child
            except BaseException:
                os.close(fd)
                raise
            self.fd, self.root, self.parent = fd, root, parent
        return self.fd, name

    def open_file(self, root: Path, rel: str) -> int:
        parent, name = self.open_parent(root, rel)
        return os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)


def _decode_line(line: bytes) -> Any:
    # 清单只有 64 位大小和纳秒时间。非 UTF-8 的 Linux 文件名需要保留转义后的代理码。
    try:
        return orjson.loads(line)
    except orjson.JSONDecodeError:
        return json.loads(line)


def _remove(path: Path) -> None:
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if stat.S_ISDIR(st.st_mode):
        shutil.rmtree(path)
    else:
        path.unlink()


def wipe_personal_files(personal_root: Path, *, employee: bool = False) -> list[str]:
    """清空个人目录中参与迁移的用户数据，返回删不掉的条目和原因。"""
    targets: list[Path] = []
    for top in ("home", "workspaces"):
        directory = personal_root / top
        if directory.is_dir() and not directory.is_symlink():
            targets.extend(sorted(directory.iterdir()))
    targets.extend(personal_root / rel for rel in _STATE_KEEP)
    if employee:
        targets.append(personal_root / EMPLOYEE_SHARED_HOME)
    failed: list[str] = []
    for path in targets:
        try:
            _remove(path)
        except OSError as error:
            failed.append(f"{path.relative_to(personal_root).as_posix()}: {error}")
    if employee:
        try:
            _replace_chat_files(personal_root, None)
        except OSError as error:
            failed.append(f"{CHAT_FILES_ROOT}: {error}")
    return failed


def _replace_chat_files(root: Path, source: Path | None, *, uid: int | None = None, gid: int | None = None) -> None:
    try:
        tmp_fd = open_operator_dir(root, CHAT_FILES_ROOT.parts[:-1], uid=uid, gid=gid, mode=0o700,
                                   create=source is not None)
    except FileNotFoundError:
        if source is None:
            return
        raise
    try:
        remove_operator_entry(tmp_fd, CHAT_FILES_ROOT.name)
        if source is not None:
            os.replace(source, CHAT_FILES_ROOT.name, dst_dir_fd=tmp_fd)
    finally:
        os.close(tmp_fd)


def _read_header(stream: BinaryIO) -> dict[str, Any] | None:
    line = stream.readline(_MAX_HEADER)
    if not line:
        return None
    if not line.endswith(b"\n"):
        raise TransferError("transfer stream truncated or header too long", "transfer_truncated")
    try:
        header = _decode_line(line)
    except ValueError as error:
        raise TransferError(f"bad frame header: {error}", "transfer_bad_stream") from error
    if not isinstance(header, dict):
        raise TransferError("bad frame header", "transfer_bad_stream")
    return header


def _read_exact(stream: BinaryIO, size: int) -> Iterator[bytes]:
    remaining = size
    while remaining:
        data = stream.read(min(remaining, _CHUNK))
        if not data:
            raise TransferError("transfer stream truncated", "transfer_truncated")
        remaining -= len(data)
        yield data


def migration_io_busy() -> bool:
    """Linux PSI 过去 10 秒有至少 10% 的时间在等磁盘时，小文件改为顺序写盘。"""
    try:
        with open("/proc/pressure/io", encoding="ascii") as handle:
            return float(handle.readline().split()[1].split("=")[1]) >= 10
    except (OSError, ValueError, IndexError):
        return False


def _write_member(directory: _DirectoryHandle, tree: Path, uid: int, gid: int, rel: str,
                  mode: int, mtime_ns: int, chunks: Iterable[bytes]) -> None:
    parent, name = directory.open_parent(tree, rel)
    tmp = _TMP_PREFIX + uuid.uuid4().hex[:12]
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    try:
        try:
            for data in chunks:
                _write_all(fd, data)
            if not rel.startswith(f"{_TURN_PATCHES}/"):
                chown_fd_to_operator(fd, uid=uid, gid=gid)
            os.fchmod(fd, mode)
            os.utime(fd, ns=(mtime_ns, mtime_ns))
        finally:
            os.close(fd)
        os.replace(tmp, name, src_dir_fd=parent, dst_dir_fd=parent)
    except BaseException:
        os.unlink(tmp, dir_fd=parent)
        raise


class _StageWriter:
    """按清单顺序接收，同一时刻最多两个小文件块写盘。大文件直接流式写入。"""

    def __init__(self, tree: Path, uid: int, gid: int):
        self.tree = tree
        self.uid = uid
        self.gid = gid
        self.pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="migration-write")
        self.pending = deque()
        self.batch: list[tuple[str, int, int, bytes]] = []
        self.buffered = 0
        self.next_check = 0.0
        self.parallel = False

    def __enter__(self):
        return self

    def __exit__(self, exc_type, *_):
        try:
            if exc_type is None or exc_type is TransferError:
                self.flush()
        finally:
            self.pool.shutdown(wait=True, cancel_futures=True)

    def _write_batch(self, batch: list) -> None:
        with closing(_DirectoryHandle()) as directory:
            for rel, mode, mtime, data in batch:
                _write_member(directory, self.tree, self.uid, self.gid, rel, mode, mtime, (data,))

    def flush(self) -> None:
        while self.pending:
            self.pending.popleft().result()
        if self.batch:
            self._write_batch(self.batch)
            self.batch = []
            self.buffered = 0

    def write(self, rel: str, mode: int, mtime: int, size: int, chunks: Iterable[bytes]) -> None:
        if size > 64 * 1024:
            self.flush()
            with closing(_DirectoryHandle()) as directory:
                _write_member(directory, self.tree, self.uid, self.gid, rel, mode, mtime, chunks)
            return
        data = b"".join(chunks)
        self.batch.append((rel, mode, mtime, data))
        self.buffered += len(data)
        if len(self.batch) < 128 and self.buffered < 512 * 1024:
            return
        now = time.monotonic()
        if now >= self.next_check:
            self.parallel = not migration_io_busy()
            self.next_check = now + 2
        if not self.parallel:
            self.flush()
            return
        if len(self.pending) >= 2:
            self.pending.popleft().result()
        self.pending.append(self.pool.submit(self._write_batch, self.batch))
        self.batch = []
        self.buffered = 0


class OperatorTransfer:
    """一个 operator 的迁移同步。源节点用 manifest/export，目标节点用 plan/stage/commit。"""

    def __init__(self, store: Any, settings: Any, admin: Any) -> None:
        self.store = store
        self.settings = settings
        self.admin = admin

    # ── 暂存目录 ────────────────────────────────────────────────────────
    def _stage_dir(self, operator: Any) -> Path:
        root = Path(self.store.operators_root) / STAGING_DIRNAME
        root.mkdir(mode=0o700, exist_ok=True)
        os.chmod(root, 0o700)
        return root / operator.name

    def need_path(self, operator: Any) -> Path:
        return self._stage_dir(operator) / "need.jsonl"

    def clear_staging(self, operator: Any) -> dict[str, Any]:
        stage = self._stage_dir(operator)
        try:
            shutil.rmtree(stage)
        except FileNotFoundError:
            if stage.exists():
                raise
            return {"ok": True, "removed": False}
        except OSError as error:
            raise TransferError(str(error), "cleanup_incomplete") from error
        return {"ok": True, "removed": True}

    # ── 源节点 ─────────────────────────────────────────────────────────
    def manifest_chunks(self, operator: Any) -> Iterator[bytes]:
        """先校验再返回生成器：错误要在响应开始前抛出，而不是流到一半断掉。"""
        personal_root = self._personal_root(operator)
        return self._manifest_gen(personal_root, self._entries(operator, personal_root))

    def _personal_root(self, operator: Any) -> Path:
        personal_root = Path(operator.personal_root).resolve()
        if not personal_root.is_dir():
            raise TransferError(f"personal root missing: {personal_root}", "transfer_root_missing")
        return personal_root

    def _entries(self, operator: Any, personal_root: Path, *, ordered: bool = True) -> Iterator[list[Any]]:
        team_root = self._team_root(operator)
        patches = employee_turn_patches_root(self.settings.data_dir, operator.name) if team_root is not None else None
        return iter_entries(personal_root, team_root=team_root, published=self._published_root(operator),
                            patches=patches, ordered=ordered)

    def estimate(self, operator: Any, block_size: int, *, timeout: float = 40) -> dict[str, int]:
        """只读文件元数据，和清单共用迁移范围；无内容读取、排序或清单落盘。"""
        deadline = time.monotonic() + timeout
        total_bytes = allocated_bytes = entries = 0
        for _, kind, size, *_ in self._entries(operator, self._personal_root(operator), ordered=False):
            entries += 1
            if kind == "f":
                total_bytes += size
                allocated_bytes += _allocated(size, block_size)
            else:
                allocated_bytes += block_size
            if entries % 1024 == 0 and time.monotonic() >= deadline:
                raise TransferError("migration estimate timed out", "migration_estimate_unavailable")
        if time.monotonic() >= deadline:
            raise TransferError("migration estimate timed out", "migration_estimate_unavailable")
        return {"bytes": total_bytes, "allocated_bytes": allocated_bytes, "entries": entries}

    def _team_root(self, operator):
        if getattr(operator, "kind", None) == "ai":
            return employee_runtime_root(self.settings.data_dir, operator.id)
        return None

    def _published_root(self, operator):
        if getattr(operator, "kind", None) == "ai":
            return employee_published_root(self.settings.data_dir, operator.id)
        return None

    def _manifest_gen(self, personal_root: Path, entries: Iterable[list[Any]]) -> Iterator[bytes]:
        buf = bytearray(frame_header({"v": PROTOCOL_VERSION, "root": str(personal_root)}))
        count = 0
        for entry in entries:
            buf += json_codec.dump_bytes(entry) + b"\n"
            count += 1
            if len(buf) >= _CHUNK:
                yield bytes(buf)
                buf.clear()
        buf += frame_header({"end": True, "count": count})
        yield bytes(buf)

    def export_chunks(
        self, operator: Any, need_lines: Iterable[bytes], *, rows: bool
    ) -> Iterator[bytes]:
        """按 need 清单的顺序吐出文件内容帧。期间消失或变成非普通文件的条目跳过。"""
        with closing(self._open_files(operator, need_lines, rows)) as opened:
            yield from self._export_files(operator, opened, rows)

    def _open_files(self, operator: Any, need_lines: Iterable[bytes], rows: bool) -> Iterator[tuple[int, str, list]]:
        # 冷盘小文件提前发起少量异步读；只保留当前窗口内的 fd，内容仍按清单顺序消费。
        personal_root = Path(operator.personal_root).resolve()
        pending = deque()
        directory = _DirectoryHandle()
        try:
            for line in need_lines:
                if not line.strip():
                    continue
                need = _decode_line(line)
                rel = _safe_rel(need[0])
                top, _, remainder = rel.partition("/")
                if top in _TEAM_PERSONAL_TOPS and (self._team_root(operator) is None or _excluded(rel)):
                    raise TransferError("unexpected employee files", "transfer_unsafe_member")
                try:
                    if top == _CHAT_FILES:
                        fd = directory.open_file(personal_root, f"{CHAT_FILES_ROOT}/{remainder}")
                    elif top == _TURN_PATCHES:
                        if getattr(operator, "kind", None) != "ai" or not _PATCH_FILENAME.fullmatch(remainder):
                            raise TransferError("invalid turn patch", "transfer_unsafe_member")
                        fd = directory.open_file(employee_turn_patches_root(self.settings.data_dir, operator.name), remainder)
                    elif top in {"team-runtime", "team-git-published"}:
                        team_root = self._team_root(operator) if top == "team-runtime" else self._published_root(operator)
                        if team_root is None or _excluded(rel):
                            raise TransferError("unexpected runtime data", "transfer_unsafe_member")
                        fd = directory.open_file(team_root, remainder)
                    else:
                        fd = directory.open_file(personal_root, rel)
                except (FileNotFoundError, NotADirectoryError):
                    if rows:
                        raise
                    continue
                except OSError as error:
                    if rows or error.errno != errno.ELOOP:
                        raise
                    continue
                pending.append((fd, rel, need))
                if 0 < need[1] <= 64 * 1024 and hasattr(os, "posix_fadvise"):
                    try:
                        os.posix_fadvise(fd, 0, need[1], os.POSIX_FADV_WILLNEED)
                    except OSError:
                        pass  # 文件系统可以不支持预读
                if len(pending) >= 24 or need[1] > 64 * 1024:
                    yield pending.popleft()
            while pending:
                yield pending.popleft()
        finally:
            directory.close()
            for fd, _, _ in pending:
                os.close(fd)

    def _export_files(self, operator: Any, opened: Iterable[tuple[int, str, list]], rows: bool) -> Iterator[bytes]:
        personal_root = Path(operator.personal_root).resolve()
        digest = hashlib.sha256()
        files = total = 0
        buf = bytearray()
        for fd, rel, need in opened:
            try:
                st = os.fstat(fd)
                if not stat.S_ISREG(st.st_mode):
                    if rows:
                        raise TransferError(f"final source entry changed type: {rel}", "transfer_source_changed")
                    continue
                size = st.st_size
                if rows and (size != need[1] or st.st_mtime_ns != need[2]):
                    raise TransferError(f"final source file changed: {rel}", "transfer_source_changed")
                buf += frame_header({"f": rel, "n": size})
                remaining = size
                while remaining:
                    data = os.read(fd, min(remaining, _CHUNK))
                    if not data:
                        if rows:
                            raise TransferError(f"final source file was truncated: {rel}", "transfer_source_changed")
                        # 读的途中文件被截短：补零凑够声明的长度。清单里的修改时间
                        # 对不上现状，下一轮会重传；冻结后的最后一轮不会遇到。
                        data = bytes(min(remaining, _CHUNK))
                    digest.update(data)
                    if len(data) == _CHUNK:
                        if buf:
                            yield bytes(buf)
                            buf.clear()
                        yield data
                        remaining -= len(data)
                        continue
                    buf += data
                    remaining -= len(data)
                    if len(buf) >= _CHUNK:
                        yield bytes(buf)
                        buf.clear()
                if rows:
                    last = os.fstat(fd)
                    if last.st_mtime_ns != st.st_mtime_ns or last.st_size != size:
                        raise TransferError(f"final source file changed while reading: {rel}", "transfer_source_changed")
            finally:
                os.close(fd)
            files += 1
            total += size
        if rows:
            payload = self.store.export_operator_rows(operator)
            data = json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
            counts = {k: len(v) if isinstance(v, list) else 1 for k, v in payload.items()}
            runtime = self._team_root(operator)
            buf += frame_header({"rows": len(data), "counts": counts, "root": str(personal_root),
                                 "team_runtime_root": str(runtime) if runtime is not None else None})
            buf += data
        buf += frame_header({"end": True, "files": files, "bytes": total, "sha256": digest.hexdigest()})
        yield bytes(buf)
        log.info("operator export: user=%s files=%d bytes=%d rows=%s", operator.username, files, total, rows)

    # ── 目标节点 ───────────────────────────────────────────────────────
    def _identity(self, operator: Any) -> tuple[int, int]:
        if operator.unix_uid is None or operator.unix_gid is None:
            # fail-closed：没有目标 uid/gid 就没法把文件交给 operator，宁可不搬。
            raise TransferError("target operator has no unix identity", "transfer_target_unprovisioned")
        return int(operator.unix_uid), int(operator.unix_gid)

    def plan(self, operator: Any, manifest: BinaryIO) -> dict[str, Any]:
        """拿源清单比对暂存树，把暂存树修到「只差普通文件内容」，need 清单落盘。"""
        uid, gid = self._identity(operator)
        stage = self._stage_dir(operator)
        capacity = migration_capacity(stage.parent)
        _require_capacity(capacity, 0, MIGRATION_RESERVE_ENTRIES)
        block_size = capacity["block_size"]
        stage.mkdir(parents=True, exist_ok=True)
        try:
            with _ManifestInventory(stage) as seen:
                stats = self._plan(operator, manifest, stage, uid, gid, block_size, seen)
        except sqlite3.OperationalError as error:
            if getattr(error, "sqlite_errorcode", None) == sqlite3.SQLITE_FULL:
                raise TransferError("target_disk_insufficient", "target_disk_insufficient") from error
            raise TransferError("transfer_inventory_failed", "transfer_inventory_failed") from error
        # 清掉本轮的临时索引和过期暂存后，核对真正要写的数据和瞬时 inode。
        _require_capacity(migration_capacity(stage), stats["need_disk_bytes"], stats["need_entries"] + 2)
        log.info("operator plan: user=%s %s", operator.username, stats)
        return {"ok": True, **stats}

    def _plan(
        self, operator: Any, manifest: BinaryIO, stage: Path, uid: int, gid: int,
        block_size: int, seen: _ManifestInventory,
    ) -> dict[str, int]:
        tree = stage / "tree"
        had_tree = tree.is_dir()
        tree.mkdir(parents=True, exist_ok=True)
        # 本轮之前的账本行作废：只有冻结后那一轮带的行才算数。
        (stage / "rows.json").unlink(missing_ok=True)
        head = _read_header(manifest)
        if not head or head.get("v") != PROTOCOL_VERSION:
            raise TransferError("unsupported manifest", "transfer_bad_stream")

        stats = {"total_files": 0, "total_bytes": 0, "need_files": 0, "need_bytes": 0, "stream_bytes": 0,
                 "need_disk_bytes": 0, "need_entries": 0}
        need_tmp = stage / "need.jsonl.tmp"
        # 暂存期间目录一律保留属主可写（Go 模块缓存那种只读目录也要能往里放文件），
        # 真实权限记下来，落位前才改回去。
        dirmodes_tmp = stage / "dirmodes.jsonl.tmp"
        ended = False
        last_parent = ""
        with need_tmp.open("wb") as need, dirmodes_tmp.open("wb") as dirmodes:
            while True:
                line = manifest.readline(_MAX_HEADER)
                if not line:
                    break
                if not line.endswith(b"\n"):
                    raise TransferError("manifest truncated", "transfer_truncated")
                try:
                    item = _decode_line(line)
                    if isinstance(item, dict):
                        if item.get("end") and int(item.get("count", -1)) == len(seen):
                            ended = True
                            break
                        raise TransferError("manifest count mismatch", "transfer_truncated")
                    rel, kind, size, mtime_ns, mode, link = item
                    size, mtime_ns = int(size), int(mtime_ns)
                    # 去掉 setuid/setgid/sticky：搬过来的文件归 operator，不该带特权位。
                    mode = int(mode) & 0o777
                except (ValueError, TypeError) as error:
                    raise TransferError(f"bad manifest line: {error}", "transfer_bad_stream") from error
                rel = _safe_rel(rel)
                top, _, remainder = rel.partition("/")
                if top == _TURN_PATCHES:
                    valid_patch = kind == "f" and _PATCH_FILENAME.fullmatch(remainder) or kind == "d" and not remainder
                    if getattr(operator, "kind", None) != "ai" or not valid_patch:
                        raise TransferError("invalid turn patch", "transfer_unsafe_member")
                    mode = 0o700 if kind == "d" else 0o600
                if top in _TEAM_PERSONAL_TOPS and (
                    getattr(operator, "kind", None) != "ai" or _excluded(rel) or (top == rel and kind != "d")
                ):
                    raise TransferError("unexpected employee files", "transfer_unsafe_member")
                seen.add(rel)
                path = tree / rel
                parent_rel = rel.rpartition("/")[0]
                if parent_rel and parent_rel != last_parent:
                    parent = os.lstat(path.parent)  # 清单父目录先于内容，这里必须已是真目录
                    if not stat.S_ISDIR(parent.st_mode):
                        raise TransferError(f"parent is not a directory: {rel}", "transfer_unsafe_member")
                # 暂存树只由本轮写入；同一父目录下的连续条目无法替换父目录本身。
                last_parent = parent_rel
                try:
                    st: os.stat_result | None = os.lstat(path)
                except FileNotFoundError:
                    st = None
                if kind == "d":
                    if st is not None and not stat.S_ISDIR(st.st_mode):
                        _remove(path)
                        st = None
                    if st is None:
                        os.mkdir(path, 0o700)
                        if top != _TURN_PATCHES:
                            chown_path_to_operator(path, uid=uid, gid=gid)
                    staged_mode = mode | 0o700
                    if st is None or stat.S_IMODE(st.st_mode) != staged_mode:
                        os.chmod(path, staged_mode)
                    if staged_mode != mode:
                        dirmodes.write(json.dumps([rel, mode], ensure_ascii=True).encode("ascii") + b"\n")
                elif kind == "l":
                    if st is not None and stat.S_ISLNK(st.st_mode) and os.readlink(path) == link:
                        continue
                    _remove(path)
                    os.symlink(link, path)
                    chown_path_to_operator(path, uid=uid, gid=gid)
                    os.utime(path, ns=(mtime_ns, mtime_ns), follow_symlinks=False)
                elif kind == "f":
                    stats["total_files"] += 1
                    stats["total_bytes"] += size
                    if (
                        st is not None
                        and stat.S_ISREG(st.st_mode)
                        and st.st_size == size
                        and st.st_mtime_ns == mtime_ns
                    ):
                        if stat.S_IMODE(st.st_mode) != mode:
                            os.chmod(path, mode)
                        continue
                    if st is not None and stat.S_ISDIR(st.st_mode):
                        _remove(path)
                    need.write(json_codec.dump_bytes([rel, size, mtime_ns, mode]) + b"\n")
                    stats["need_files"] += 1
                    stats["need_disk_bytes"] += _allocated(size, block_size)
                    stats["need_entries"] += int(st is None or not stat.S_ISREG(st.st_mode))
                    stats["need_bytes"] += size
                    stats["stream_bytes"] += len(frame_header({"f": rel, "n": size})) + size
                else:
                    raise TransferError(f"unknown entry kind: {kind!r}", "transfer_bad_stream")
        if not ended:
            need_tmp.unlink(missing_ok=True)
            dirmodes_tmp.unlink(missing_ok=True)
            raise TransferError("manifest truncated", "transfer_truncated")

        # 暂存树里源上已没有的条目（含上一轮中断留下的临时文件）一律删掉。
        if had_tree:
            for dirpath, dirnames, filenames in os.walk(tree):
                rel_dir = Path(dirpath).relative_to(tree).as_posix()
                prefix = "" if rel_dir == "." else rel_dir + "/"
                removed = set(seen.stale(prefix, dirnames))
                for name in removed:
                    _remove(Path(dirpath) / name)
                dirnames[:] = [name for name in dirnames if name not in removed]
                for name in seen.stale(prefix, filenames):
                    _remove(Path(dirpath) / name)
        os.replace(need_tmp, stage / "need.jsonl")
        os.replace(dirmodes_tmp, stage / "dirmodes.jsonl")
        return stats

    def stage(self, operator: Any, frames: BinaryIO) -> dict[str, Any]:
        """收 export 的帧流写进暂存树。每个文件先写临时名，落完属主/权限/时间再改名。"""
        uid, gid = self._identity(operator)
        stage = self._stage_dir(operator)
        tree = stage / "tree"
        need_file = self.need_path(operator)
        if not need_file.is_file():
            raise TransferError("no transfer plan for this user", "transfer_no_plan")
        capacity = migration_capacity(stage)
        _require_capacity(capacity, 0, 2)
        block_size = capacity["block_size"]
        unchecked_bytes = unchecked_files = 0
        digest = hashlib.sha256()
        files = 0
        total = 0
        counts: dict[str, Any] | None = None
        # 账本行收完、结尾校验也过了才改名成 rows.json：落位只认完整的那一份。
        rows_tmp = stage / "rows.json.tmp"
        rows_tmp.unlink(missing_ok=True)
        def content(size: int) -> Iterator[bytes]:
            for data in _read_exact(frames, size):
                digest.update(data)
                yield data

        with need_file.open("rb") as need, _StageWriter(tree, uid, gid) as writer:

            def next_need(rel: str) -> list[Any]:
                # 源节点按 need 顺序发，跳过的只会是期间消失的文件。
                for line in need:
                    entry = _decode_line(line)
                    if entry[0] == rel:
                        return entry
                raise TransferError(f"file not in transfer plan: {rel}", "transfer_bad_stream")

            while True:
                header = _read_header(frames)
                if header is None:
                    raise TransferError("transfer stream truncated", "transfer_truncated")
                if "f" in header:
                    rel = _safe_rel(header["f"])
                    size = int(header["n"])
                    _, _, mtime_ns, mode = next_need(rel)
                    if unchecked_files >= _CAPACITY_RECHECK_FILES or unchecked_bytes + size >= _CAPACITY_RECHECK_BYTES:
                        _require_capacity(migration_capacity(stage), _allocated(size, block_size), 1)
                        unchecked_bytes = unchecked_files = 0
                    writer.write(rel, mode, mtime_ns, size, content(size))
                    files += 1
                    total += size
                    unchecked_bytes += size
                    unchecked_files += 1
                elif "rows" in header:
                    writer.flush()
                    counts = dict(header.get("counts") or {})
                    rows_size = int(header["rows"])
                    _require_capacity(migration_capacity(stage), _allocated(rows_size, block_size), 1)
                    with rows_tmp.open("wb") as handle:
                        handle.write(frame_header({"root": header.get("root"), "counts": counts,
                                                   "team_runtime_root": header.get("team_runtime_root")}))
                        for data in _read_exact(frames, rows_size):
                            handle.write(data)
                elif header.get("end"):
                    break
                else:
                    raise TransferError("unknown frame", "transfer_bad_stream")
        if (
            int(header.get("files", -1)) != files
            or int(header.get("bytes", -1)) != total
            or header.get("sha256") != digest.hexdigest()
        ):
            # 内容校验不过：分不清哪个文件坏了，整个暂存作废重来。
            shutil.rmtree(stage, ignore_errors=True)
            raise TransferError("transfer checksum mismatch", "transfer_checksum_mismatch")
        if counts is not None:
            os.replace(rows_tmp, stage / "rows.json")
        log.info("operator stage: user=%s files=%d bytes=%d", operator.username, files, total)
        return {"ok": True, "files": files, "bytes": total, "rows": counts}

    def commit(self, operator: Any) -> dict[str, Any]:
        """暂存树落位 + 导入账本行。调用方保证最后一轮同步已在冻结后完成。"""
        self._identity(operator)
        stage = self._stage_dir(operator)
        tree = stage / "tree"
        rows_file = stage / "rows.json"
        if not tree.is_dir() or not rows_file.is_file():
            raise TransferError("staging incomplete: no final sync", "transfer_no_plan")
        with rows_file.open("rb") as handle:
            meta = json_codec.loads(handle.readline())
            rows = json_codec.loads(handle.read())
        source_root = str(meta.get("root") or "").strip()
        if not source_root:
            raise TransferError("staging has no source root", "transfer_bad_manifest")
        files_total, counts = _count_staging(tree)
        dirmodes = stage / "dirmodes.jsonl"
        if dirmodes.is_file():
            # 子先于父：父目录先变只读也不挡住子目录改权限（root 本就不受限，这里是保险）。
            for line in reversed(dirmodes.read_bytes().splitlines()):
                rel, mode = _decode_line(line)
                os.chmod(tree / _safe_rel(rel), int(mode) & 0o777)
        target_root = Path(operator.personal_root).resolve()
        replaced = self.store.replace_operator_rows(
            operator, rows, source_root=source_root, target_root=str(target_root)
        )
        placed = self._place_files(tree, target_root, operator, meta.get("team_runtime_root"), counts)
        shutil.rmtree(stage, ignore_errors=True)
        return {
            "ok": True,
            "user_id": operator.name,
            "username": operator.username,
            "personal_root": str(target_root),
            "rows": replaced,
            "files": placed,
            # 与源清单的普通文件数同口径，控制面校验阶段拿来对账。
            "files_total": files_total,
        }

    def _place_files(self, tree: Path, target_root: Path, operator: Any,
                     source_runtime: str | None, counts: Counter) -> dict[str, int]:
        # 替换固定目录会改变 inode；落位失败也不能继续信任旧修复标记。
        self.admin._invalidate_repair_marker(operator, self.settings)
        placed: dict[str, int] = {}
        target_root.mkdir(parents=True, exist_ok=True)
        for top in ("home", "workspaces"):
            source = tree / top
            if not source.exists():
                continue
            destination = target_root / top
            _remove(destination)
            os.replace(source, destination)
            placed[top] = counts[top]
        runtime = self._team_root(operator)
        if runtime is not None:
            shared = tree / EMPLOYEE_SHARED_HOME
            if shared.is_symlink():
                raise TransferError("invalid employee shared HOME", "transfer_unsafe_member")
            destination = target_root / EMPLOYEE_SHARED_HOME
            _remove(destination)
            if shared.is_dir():
                os.replace(shared, destination)
                placed[EMPLOYEE_SHARED_HOME] = counts[EMPLOYEE_SHARED_HOME]
            chat_files = tree / _CHAT_FILES
            if chat_files.is_symlink():
                raise TransferError("invalid employee chat files", "transfer_unsafe_member")
            if chat_files.is_dir():
                placed[_CHAT_FILES] = counts[_CHAT_FILES]
                uid, gid = self._identity(operator)
                _replace_chat_files(target_root, chat_files, uid=uid, gid=gid)
            else:
                _replace_chat_files(target_root, None)
            source = tree / "team-runtime"
            if source.is_symlink():
                raise TransferError("invalid runtime root", "transfer_unsafe_member")
            if source.is_dir():
                # Operator owns each home/state, never the directories selecting the scope.
                for scope in (source, *source.iterdir()):
                    if scope.is_symlink() or not scope.is_dir():
                        raise TransferError("invalid runtime scope", "transfer_unsafe_member")
                    if os.geteuid() == 0:
                        os.chown(scope, 0, 0)
                    os.chmod(scope, 0o711)
                runtime.parent.mkdir(mode=0o711, parents=True, exist_ok=True)
            _remove(runtime)
            if source.is_dir():
                os.replace(source, runtime)
                placed["team-runtime"] = counts["team-runtime"]
                if source_runtime != str(runtime):
                    from awb_node.team.codex_migration import relocate_rollout_index

                    relocate_rollout_index(operator, source_runtime, runtime)
            records = tree / _TURN_PATCHES
            record_root = employee_turn_patches_root(self.settings.data_dir, operator.name)
            if record_root.parent.is_symlink() or records.is_symlink():
                raise TransferError("invalid turn patch directory", "transfer_unsafe_member")
            _remove(record_root)
            if records.is_dir():
                record_root.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                os.replace(records, record_root)
                placed[_TURN_PATCHES] = counts[_TURN_PATCHES]
        published = tree / "team-git-published"
        if published.exists():
            if self._published_root(operator) is None or published.is_symlink():
                raise TransferError("unexpected published Git objects", "transfer_unsafe_member")
            from awb_node.team.repos import restore_published_views

            restore_published_views(self.settings, operator, published)
            placed["team-git-published"] = counts["team-git-published"]
        # state 下逐项整体替换：归档里没有的那项也要删掉目标上的旧副本，否则迁回
        # 曾经待过的节点会捡回上次留下的旧绑定 / 旧开关。
        for rel in _STATE_KEEP:
            destination = target_root / rel
            _remove(destination)
            source = tree / rel
            if source.exists() or source.is_symlink():
                destination.parent.mkdir(parents=True, exist_ok=True)
                os.replace(source, destination)
        placed["state"] = counts["state"]
        # 归位后跑一次隔离供给：补建缺失的固定目录、摆正 mode、重连 skills/plugins
        # 的软链桥。检查通过才记录新目录的修复标记，翻归属推投影不再重复遍历。
        self.admin._repair_operator_tree(operator)
        doctor = self.admin.operator_doctor(operator.id)
        if not doctor.get("ok"):
            raise TransferError("operator isolation check failed after placement", "transfer_isolation_failed")
        self.admin._record_repair_marker(operator, self.settings)
        return placed


def _write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def _count_staging(tree: Path) -> tuple[int, Counter]:
    """独立核对落盘普通文件数，同时统计各目录条目。scandir 可复用目录项的类型。"""
    counts = Counter()
    regular = 0
    pending = [(tree, "")]
    while pending:
        directory, top = pending.pop()
        with os.scandir(directory) as entries:
            for entry in entries:
                if entry.is_dir(follow_symlinks=False):
                    pending.append((entry.path, top or entry.name))
                else:
                    counts[top or entry.name] += 1
                    if entry.is_file(follow_symlinks=False):
                        regular += 1
    return regular, counts
