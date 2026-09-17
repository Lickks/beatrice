"""账号跨节点迁移：把 operator 的落盘数据打成一个归档，以及把它落回目标节点。

这一层负责文件树，账本行交给 ``store/transfer.py``。两件事必须同时做对，少一半
会静默坏掉：只搬文件不搬行 → 侧栏空空；只搬行不搬文件 → 会话点进去没内容。

搬什么：``personal_root`` 下的 ``home/``、``workspaces/``，以及 ``state/ssh/targets/``
（会话到 SSH 主机的绑定）。**不搬**运行态（``state/{ccmgr,codex,tmux-logs}``、
``home/tmp/``）和派生凭据（``codex-home/auth.json``）——后者由目标节点按平台订阅
重新派生；搬过去等于复制认证目录，违反隔离不变量第 13 条。

注意 ``home/.xdt-server/v1/claude-home/projects``（Claude transcript）与
``codex-home/{sessions,archived_sessions}``（Codex rollout）**必须搬**：那正是续聊
要用的东西。这两个 home 目录只能按文件排除凭据，不能整棵不要。

``codex-home/config.toml`` **要搬**：它现在不装凭证（provider 锁走 spawn 时的 ``-c``），
装的是用户自己的东西——装了哪些 codex 插件、信任了哪些 hook、信过哪些项目目录。不搬
的表现是迁移完插件全没了，而且是静默的（文件在、启用条目不在）。与
``~/.claude/settings.json`` 同等对待。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import tarfile
import uuid
from pathlib import Path
from typing import Any

from awb_common.ownership import chown_tree_to_operator
from awb_common.store.transfer import TransferError

log = logging.getLogger("awb.node-ops.transfer")

ARCHIVE_FORMAT_VERSION = 1
MANIFEST_NAME = "manifest.json"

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

#: ``state`` 下唯一要搬的子路径。cc-mgr / codex / tmux 的运行态 socket、日志
#: 都不搬——目标节点重建即可。
_STATE_KEEP_PREFIX = "state/ssh/targets"

#: 归档总体积上限（解压后的文件字节数）。预检在控制面侧估过磁盘，这里是兜底，
#: 防止一个损坏/伪造的归档把目标节点磁盘撑爆。
DEFAULT_MAX_BYTES = 64 * 1024 * 1024 * 1024


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _excluded(rel_posix: str) -> bool:
    if rel_posix in _HOME_EXCLUDES:
        return True
    return any(rel_posix.startswith(item + "/") for item in _HOME_EXCLUDES)


def _collect_members(personal_root: Path) -> list[tuple[Path, str]]:
    """列出要进归档的成员：``(绝对路径, 归档内相对 posix 名)``。

    目录先于其内容、同级按名字排序，归档内容因此是确定的（同样的树给出同样的
    成员顺序，便于比对）。
    """
    members: list[tuple[Path, str]] = []

    def walk(base_rel: str) -> None:
        base = personal_root / base_rel
        if not base.exists():
            return
        for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
            directory = Path(dirpath)
            rel = directory.relative_to(personal_root).as_posix()
            if _excluded(rel):
                dirnames[:] = []
                continue
            members.append((directory, rel))
            kept: list[str] = []
            for name in sorted(dirnames):
                child = directory / name
                child_rel = f"{rel}/{name}"
                if _excluded(child_rel):
                    continue
                if child.is_symlink():
                    # 软链本身要进归档（skills/MCP 配置就是链过去的），但不跟进去。
                    members.append((child, child_rel))
                    continue
                kept.append(name)
            dirnames[:] = kept
            for name in sorted(filenames):
                child = directory / name
                child_rel = f"{rel}/{name}"
                if _excluded(child_rel):
                    continue
                members.append((child, child_rel))

    walk("home")
    walk("workspaces")

    state_targets = personal_root / "state" / "ssh" / "targets"
    if state_targets.is_dir():
        for dirpath, _dirnames, filenames in os.walk(state_targets, followlinks=False):
            directory = Path(dirpath)
            members.append((directory, directory.relative_to(personal_root).as_posix()))
            for name in sorted(filenames):
                child = directory / name
                members.append((child, child.relative_to(personal_root).as_posix()))

    return members


class OperatorTransfer:
    """一个 operator 的导出/导入。构造需要 store + settings + admin（供给用）。"""

    def __init__(self, store: Any, settings: Any, admin: Any) -> None:
        self.store = store
        self.settings = settings
        self.admin = admin

    # ── 导出 ─────────────────────────────────────────────────────────────
    def _transfer_root(self) -> Path:
        root = Path(self.settings.data_dir) / "transfer"
        root.mkdir(parents=True, exist_ok=True)
        return root

    def export(self, operator: Any, *, archive_name: str | None = None) -> dict[str, Any]:
        """把 operator 的落盘数据 + 账本行打成一个 ``.tar.gz``。

        调用方（控制面）负责先停该用户的运行时再导出，保证快照一致。
        """
        personal_root = Path(operator.personal_root).resolve()
        if not personal_root.is_dir():
            raise TransferError(
                f"personal root missing: {personal_root}", "transfer_root_missing"
            )
        name = str(archive_name or f"{operator.username}-{uuid.uuid4().hex[:12]}.tar.gz")
        safe_name = Path(name).name  # 杜绝 ../ 之类
        archive_path = self._transfer_root() / safe_name

        members = _collect_members(personal_root)
        manifest = {
            "version": ARCHIVE_FORMAT_VERSION,
            "username": operator.username,
            "operator_name": operator.name,
            "personal_root": str(personal_root),
            "operators_root": str(self.store.operators_root),
            "rows": self.store.export_operator_rows(operator),
        }

        files = 0
        total_bytes = 0
        manifest_bytes = json.dumps(
            manifest, ensure_ascii=False, sort_keys=True
        ).encode("utf-8")
        with tarfile.open(archive_path, "w:gz") as tar:
            info = tarfile.TarInfo(MANIFEST_NAME)
            info.size = len(manifest_bytes)
            info.mtime = 0
            tar.addfile(info, _BytesReader(manifest_bytes))
            for path, arcname in members:
                try:
                    tar.add(path, arcname=arcname, recursive=False)
                except OSError as error:
                    raise TransferError(
                        f"failed to archive {path}: {error}", "transfer_archive_failed"
                    ) from error
                if path.is_file() and not path.is_symlink():
                    files += 1
                    try:
                        total_bytes += path.stat().st_size
                    except OSError:
                        pass

        digest = sha256_file(archive_path)
        log.info(
            "operator export: user=%s files=%d bytes=%d archive=%s",
            operator.username,
            files,
            total_bytes,
            archive_path.name,
        )
        return {
            "ok": True,
            "archive_path": str(archive_path),
            "archive_name": archive_path.name,
            "sha256": digest,
            "files": files,
            "bytes": total_bytes,
            "archive_bytes": archive_path.stat().st_size,
            "username": operator.username,
            "personal_root": str(personal_root),
            "operators_root": str(self.store.operators_root),
            "rows": {
                key: len(value) if isinstance(value, list) else 1
                for key, value in manifest["rows"].items()
            },
        }

    def cleanup_export(self, archive_path: str) -> dict[str, Any]:
        """删掉导出产物。失败/完成后控制面会调它，别把临时归档堆在节点上。"""
        path = Path(archive_path)
        root = self._transfer_root().resolve()
        try:
            resolved = path.resolve()
            resolved.relative_to(root)
        except (OSError, ValueError):
            raise TransferError("refusing to delete outside transfer root", "bad_params")
        removed = False
        if resolved.is_file():
            resolved.unlink()
            removed = True
        return {"ok": True, "removed": removed, "archive_path": str(resolved)}

    # ── 导入 ─────────────────────────────────────────────────────────────
    def import_archive(
        self,
        operator: Any,
        *,
        archive_path: str,
        sha256: str | None = None,
        source_root: str | None = None,
    ) -> dict[str, Any]:
        """把归档落回目标节点上的这个 operator（行 + 文件 + 属主 + 一致性修复）。

        ``source_root`` 是源节点 personal_root；不传则用归档 manifest 里的值。
        ``sha256`` 传了就核对整包，防止传输途中损坏。
        """
        path = Path(archive_path)
        if not path.is_file():
            raise TransferError(f"archive missing: {archive_path}", "transfer_archive_missing")
        if sha256 and sha256_file(path) != str(sha256).lower():
            raise TransferError("archive checksum mismatch", "transfer_checksum_mismatch")

        target_root = Path(operator.personal_root).resolve()
        if operator.unix_uid is None or operator.unix_gid is None:
            # fail-closed：没有目标 uid/gid 就没法把文件交给 operator，宁可不搬。
            raise TransferError(
                "target operator has no unix identity", "transfer_target_unprovisioned"
            )

        staging = self._transfer_root() / f"import-{uuid.uuid4().hex[:12]}"
        staging.mkdir(parents=True, exist_ok=True)
        try:
            manifest = self._extract(path, staging)
            rows = manifest.get("rows") or {}
            src_root = str(source_root or manifest.get("personal_root") or "").strip()
            if not src_root:
                raise TransferError("archive manifest has no personal_root", "transfer_bad_manifest")

            replaced = self.store.replace_operator_rows(
                operator, rows, source_root=src_root, target_root=str(target_root)
            )
            placed = self._place_files(staging, target_root, operator)
        finally:
            shutil.rmtree(staging, ignore_errors=True)

        return {
            "ok": True,
            "user_id": operator.name,
            "username": operator.username,
            "personal_root": str(target_root),
            "rows": replaced,
            "files": placed,
        }

    def _extract(self, archive_path: Path, staging: Path) -> dict[str, Any]:
        dest = staging.resolve()
        with tarfile.open(archive_path, "r:gz") as tar:
            members = tar.getmembers()
            manifest_member = next((m for m in members if m.name == MANIFEST_NAME), None)
            if manifest_member is None:
                raise TransferError("archive has no manifest", "transfer_bad_manifest")
            total = 0
            for member in members:
                if member.name == MANIFEST_NAME:
                    continue
                self._validate_member(member, dest)
                if member.isfile():
                    total += member.size
            max_bytes = int(getattr(self.settings, "transfer_max_bytes", 0) or 0) or DEFAULT_MAX_BYTES
            if total > max_bytes:
                raise TransferError(
                    f"archive too large: {total} > {max_bytes}", "transfer_too_large"
                )
            handle = tar.extractfile(manifest_member)
            if handle is None:
                raise TransferError("archive manifest unreadable", "transfer_bad_manifest")
            try:
                manifest = json.loads(handle.read().decode("utf-8"))
            except (ValueError, UnicodeDecodeError) as error:
                raise TransferError(
                    f"archive manifest invalid: {error}", "transfer_bad_manifest"
                ) from error
            # 逐个成员解，不用 extractall：已经把成员名与链接目标逐一验过。
            for member in members:
                if member.name == MANIFEST_NAME:
                    continue
                tar.extract(member, dest, set_attrs=False)
        return manifest

    @staticmethod
    def _validate_member(member: tarfile.TarInfo, dest: Path) -> None:
        """挡住路径穿越、绝对路径、越界软链、以及设备/管道这类特殊成员。"""
        name = member.name
        if not name or name.startswith("/") or name.startswith("\\"):
            raise TransferError(f"unsafe archive member: {name}", "transfer_unsafe_member")
        parts = Path(name.replace("\\", "/")).parts
        if any(part == ".." for part in parts):
            raise TransferError(f"unsafe archive member: {name}", "transfer_unsafe_member")
        if member.isdev() or member.isfifo():
            raise TransferError(
                f"unsupported archive member type: {name}", "transfer_unsafe_member"
            )
        joined = (dest / name)
        try:
            joined.resolve().relative_to(dest)
        except (OSError, ValueError) as error:
            raise TransferError(
                f"archive member escapes destination: {name}", "transfer_unsafe_member"
            ) from error
        if member.issym() or member.islnk():
            link = member.linkname
            if link.startswith("/") or link.startswith("\\"):
                raise TransferError(
                    f"absolute link target: {name} -> {link}", "transfer_unsafe_member"
                )
            base = joined.parent if member.issym() else dest
            try:
                (base / link).resolve().relative_to(dest)
            except (OSError, ValueError) as error:
                raise TransferError(
                    f"link target escapes destination: {name} -> {link}",
                    "transfer_unsafe_member",
                ) from error

    def _place_files(
        self, staging: Path, target_root: Path, operator: Any
    ) -> dict[str, int]:
        if staging.resolve() == target_root.resolve():
            raise TransferError("staging equals target", "transfer_bad_params")
        placed: dict[str, int] = {}
        for top in ("home", "workspaces"):
            source = staging / top
            if not source.exists():
                continue
            destination = target_root / top
            _replace_tree(source, destination)
            placed[top] = _count_entries(destination)
        # state 下只带来了 state/ssh/targets，合并进去即可。
        staged_state = staging / "state"
        if staged_state.is_dir():
            destination = target_root / "state"
            destination.mkdir(parents=True, exist_ok=True)
            shutil.copytree(
                staged_state, destination, dirs_exist_ok=True, symlinks=True
            )
            placed["state"] = _count_entries(destination)

        uid, gid = operator.unix_uid, operator.unix_gid
        for top in ("home", "workspaces", "state"):
            subtree = target_root / top
            if subtree.exists():
                chown_tree_to_operator(subtree, uid=uid, gid=gid)
        # 归位后跑一次隔离供给：补建缺失的固定目录、摆正 mode、重连 skills/plugins
        # 的软链桥。这步是幂等的，也是不变量第 16 条「失败即回滚」的落点。
        self.admin._repair_operator_tree(operator)
        return placed


class _BytesReader:
    """把一段 bytes 当只读文件对象喂给 ``tar.addfile``。"""

    def __init__(self, data: bytes) -> None:
        self._data = data
        self._offset = 0

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0:
            chunk = self._data[self._offset :]
            self._offset = len(self._data)
            return chunk
        chunk = self._data[self._offset : self._offset + size]
        self._offset += len(chunk)
        return chunk


def _replace_tree(source: Path, destination: Path) -> None:
    """用 ``source`` 整棵替换 ``destination``（目录整体换掉，不做逐文件合并）。"""
    if destination.exists() or destination.is_symlink():
        if destination.is_symlink():
            destination.unlink()
        else:
            shutil.rmtree(destination)
    shutil.move(str(source), str(destination))


def _count_entries(root: Path) -> int:
    count = 0
    for _dirpath, _dirnames, filenames in os.walk(root, followlinks=False):
        count += len(filenames)
    return count
