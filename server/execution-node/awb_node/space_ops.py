"""控制面调过来的空间清理操作：浏览、扫描、清理、回收站。

判定在 ``awb_common.space``（root 身份只读 ``lstat``）；真正的移动 / 删除以账号自己的
身份在 /cmd 那套沙箱里跑 ``mv`` / ``rm``——内核和挂载表决定它够得到哪里，删不出它自己的树。
回收站在账号的 ``home/.beatrice-trash/<时间戳>-<清理单 id>/`` 里，文件都是账号自己移进去的，
属主不变；``items/<序号>`` 是移进来的条目，``manifest`` 每行 ``序号<TAB>原路径``。
"""

from __future__ import annotations

import logging
import os
import subprocess
import time
from pathlib import Path
from typing import Any, Callable

from awb_common import space
from awb_common.node_ops import NodeOpsError
from awb_common.store.types import Operator

log = logging.getLogger("awb.space")

#: 一次清理最长等多久（立即释放大缓存目录要 rm 很多文件）
RUN_TIMEOUT_SEC = 1800.0

# $1 = personal_root, $2 = 批次目录；stdin 每行一条相对路径。逐条回 ok / err。
TRASH_SCRIPT = r"""
root=$1 b=$2 i=0
mkdir -p -- "$b/items" || exit 21
chmod 700 -- "$b"
while IFS= read -r rel; do
  i=$((i+1))
  if mv -- "$root/$rel" "$b/items/$i" 2>/dev/null; then
    printf '%s\t%s\n' "$i" "$rel" >> "$b/manifest"; echo ok
  else
    echo err
  fi
done
"""

# $1 = personal_root；stdin 每行一条相对路径。只读目录（go mod 缓存）先补上写权限再删。
PURGE_SCRIPT = r"""
root=$1
while IFS= read -r rel; do
  p="$root/$rel"
  if [ -d "$p" ] && [ ! -L "$p" ]; then chmod -R u+w -- "$p" 2>/dev/null; fi
  rm -rf -- "$p" 2>/dev/null
  if [ -e "$p" ] || [ -L "$p" ]; then echo err; else echo ok; fi
done
"""

# $1 = personal_root, $2 = 批次目录；stdin 每行 `序号<TAB>原路径`。原位置已有东西就不覆盖。
RESTORE_SCRIPT = r"""
root=$1 b=$2
tab=$(printf '\t')
while IFS= read -r line; do
  i=${line%%"$tab"*} rel=${line#*"$tab"}
  t="$root/$rel"
  if [ -e "$t" ] || [ -L "$t" ]; then echo exists; continue; fi
  if mkdir -p -- "$(dirname -- "$t")" && mv -- "$b/items/$i" "$t"; then echo ok; else echo err; fi
done
"""

# $1 = 批次目录；stdin 是新的 manifest（空 = 整批删掉）
REWRITE_SCRIPT = r"""
b=$1
cat > "$b/manifest.new" || exit 21
if [ -s "$b/manifest.new" ]; then mv -f -- "$b/manifest.new" "$b/manifest"; else chmod -R u+w -- "$b" 2>/dev/null; rm -rf -- "$b"; fi
"""

# $1.. = 要删的批次目录
DROP_SCRIPT = r"""
for b in "$@"; do chmod -R u+w -- "$b" 2>/dev/null; rm -rf -- "$b"; done
"""

Spawn = Callable[[list[str]], subprocess.Popen]


def _run(spawn: Spawn, script: str, args: list[str], stdin: str = "") -> list[str]:
    proc = spawn(["sh", "-c", script, "sh", *args])
    try:
        out, err = proc.communicate(stdin.encode("utf-8"), timeout=RUN_TIMEOUT_SEC)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        raise NodeOpsError("cleanup timed out", "space_timeout") from None
    if proc.returncode:
        raise NodeOpsError(err.decode("utf-8", "replace").strip() or f"exit {proc.returncode}", "space_exec_failed")
    return out.decode("utf-8", "replace").splitlines()


class SpaceOps:
    def __init__(
        self,
        node_ops: Any,
        *,
        spawn_for: Callable[[Operator], Spawn] | None = None,
        proc_root: str = "/proc",
        now: Callable[[], float] = time.time,
    ) -> None:
        self.node_ops = node_ops
        self.proc_root = proc_root
        self.now = now
        self._spawn_for = spawn_for or self._sandbox_spawn

    def _sandbox_spawn(self, operator: Operator) -> Spawn:
        from awb_node.workspace.operator_fs import operator_spawn

        # 账号超额时 /cmd 沙箱会把个人目录挂成只读；清理恰恰在这时最要紧，不能被它挡住。
        return operator_spawn(self.node_ops.settings, operator, enforce_quota=False)

    def _operator(self, params: dict[str, Any]) -> Operator:
        if not str(params.get("user_id") or "").strip():
            raise NodeOpsError("user_id required", "bad_params")
        return self.node_ops._operator({"user_id": params["user_id"]})  # noqa: SLF001

    @staticmethod
    def _rel(raw: Any) -> str:
        try:
            return space.normalize_rel(raw)
        except space.SpaceError as error:
            raise NodeOpsError(str(error), error.code) from error

    @staticmethod
    def _items(raw: Any) -> dict[str, dict[str, Any]]:
        try:
            return space.normalize_items(raw)
        except space.SpaceError as error:
            raise NodeOpsError(str(error), error.code) from error

    # -- 浏览 / 扫描 ---------------------------------------------------------

    def list(self, params: dict[str, Any]) -> dict[str, Any]:
        rel = self._rel(params.get("path"))
        try:
            refresh = bool(params.get("refresh"))
            if params.get("scope") == "node":
                return space.list_dir(Path(self.node_ops.settings.data_dir), rel, readonly=True, refresh=refresh)
            return space.list_dir(Path(self._operator(params).personal_root), rel, refresh=refresh)
        except space.SpaceError as error:
            raise NodeOpsError(str(error), error.code) from error

    def scan(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        root = Path(operator.personal_root)
        scans = space.scan_items(root, self._items(params.get("items")), now=self.now())
        return {
            "items": {key: scan.view() for key, scan in scans.items()},
            "top_files": space.top_files(root) if params.get("top_files") else [],
        }

    # -- 清理 ---------------------------------------------------------------

    def clean(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        order_id = str(params.get("order_id") or "")
        if not space._BATCH_RE.match(f"0000000000-{order_id}"):  # noqa: SLF001
            raise NodeOpsError("order_id required", "bad_params")
        mode = str(params.get("mode") or "")
        if mode not in ("trash", "purge"):
            raise NodeOpsError("mode must be trash or purge", "bad_params")
        root = Path(operator.personal_root)
        skipped: list[dict[str, str]] = []
        candidates: list[space.Unit] = []
        if params.get("paths") is not None:
            for raw in params.get("paths") or []:
                for rel in space.expand_path(root, self._rel(raw)):
                    checked = self._check_path(root, rel)
                    if isinstance(checked, str):
                        skipped.append({"path": rel, "reason": checked})
                    else:
                        candidates.append(checked)
        else:
            # 执行时按同一套规则重新判一次：预览之后被改过、已不符合条件的不会在这里
            scans = space.scan_items(root, self._items(params.get("items")), now=self.now())
            candidates = [u for scan in scans.values() for u in scan.units if not space.is_protected(u.rel)]
        opened = space.open_paths(int(operator.unix_uid), self.proc_root) if operator.unix_uid is not None else set()
        ready: list[space.Unit] = []
        for unit in candidates:
            if space.in_use(str(root / unit.rel), opened):
                skipped.append({"path": unit.rel, "reason": "space_in_use"})
            else:
                ready.append(unit)
        cleaned: list[str] = []
        failed: list[str] = []
        freed = 0
        if ready:
            spawn = self._spawn_for(operator)
            listing = "".join(f"{u.rel}\n" for u in ready)
            if mode == "trash":
                batch = root / space.TRASH_DIR / space.batch_name(order_id, self.now())
                lines = _run(spawn, TRASH_SCRIPT, [str(root), str(batch)], listing)
            else:
                lines = _run(spawn, PURGE_SCRIPT, [str(root)], listing)
            for unit, status in zip(ready, lines + ["err"] * (len(ready) - len(lines))):
                if status == "ok":
                    cleaned.append(unit.rel)
                    freed += unit.bytes
                else:
                    failed.append(unit.rel)
        self._invalidate(operator)
        log.info(
            "space clean user=%s order=%s mode=%s cleaned=%d skipped=%d failed=%d freed=%d",
            operator.name, order_id, mode, len(cleaned), len(skipped), len(failed), freed,
        )
        return {"cleaned": cleaned, "skipped": skipped, "failed": failed, "freed_bytes": freed}

    @staticmethod
    def _check_path(root: Path, rel: str) -> space.Unit | str:
        if not rel or space.is_protected(rel):
            return "space_path_protected"
        if space.has_symlink_parent(root, rel):
            return "space_path_invalid"
        target = root / rel
        if not os.path.lexists(target):
            return "space_path_missing"
        stats = space.tree_stats(target)
        if stats.has_protected and space._under(rel, "home"):  # noqa: SLF001
            return "space_path_protected"
        return space.Unit(rel, stats.bytes)

    def _invalidate(self, operator: Operator) -> None:
        from awb_common.quota import disk as quota

        quota.invalidate(operator.personal_root)
        space.STATS_CACHE.clear()

    # -- 回收站 -------------------------------------------------------------

    def _batches(self, root: Path) -> list[tuple[Path, int, str]]:
        trash = root / space.TRASH_DIR
        out = []
        try:
            names = sorted(os.listdir(trash))
        except OSError:
            return out
        for name in names:
            parsed = space.parse_batch(name)
            if parsed is not None:
                out.append((trash / name, parsed[0], parsed[1]))
        return out

    @staticmethod
    def _manifest(batch: Path) -> list[tuple[str, str]]:
        try:
            text = (batch / "manifest").read_text(encoding="utf-8")
        except OSError:
            return []
        rows = []
        for line in text.splitlines():
            index, sep, rel = line.partition("\t")
            if sep and index.isdigit():
                rows.append((index, rel))
        return rows

    def trash_list(self, params: dict[str, Any]) -> dict[str, Any]:
        root = Path(self._operator(params).personal_root)
        batches = []
        for batch, created, order_id in self._batches(root):
            entries = [
                {"path": rel, "bytes": space.tree_stats(batch / "items" / index).bytes}
                for index, rel in self._manifest(batch)
            ]
            batches.append({
                "id": order_id,
                "created_at": created,
                "expires_at": created + space.TRASH_TTL_SEC,
                "bytes": sum(e["bytes"] for e in entries),
                "entries": entries,
            })
        return {"batches": batches}

    def _batch(self, root: Path, batch_id: str) -> Path:
        for batch, _created, order_id in self._batches(root):
            if order_id == batch_id:
                return batch
        raise NodeOpsError(f"trash batch not found: {batch_id}", "not_found")

    def trash_restore(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        root = Path(operator.personal_root)
        batch = self._batch(root, str(params.get("batch_id") or ""))
        rows = self._manifest(batch)
        wanted = None if params.get("paths") is None else {self._rel(p) for p in params["paths"]}
        picked = [row for row in rows if wanted is None or row[1] in wanted]
        spawn = self._spawn_for(operator)
        lines = _run(spawn, RESTORE_SCRIPT, [str(root), str(batch)], "".join(f"{i}\t{rel}\n" for i, rel in picked)) if picked else []
        restored, skipped = [], []
        done: set[str] = set()
        for (index, rel), status in zip(picked, lines + ["err"] * (len(picked) - len(lines))):
            if status == "ok":
                restored.append(rel)
                done.add(index)
            else:
                skipped.append({"path": rel, "reason": "space_restore_target_exists" if status == "exists" else "space_restore_failed"})
        left = [row for row in rows if row[0] not in done]
        _run(spawn, REWRITE_SCRIPT, [str(batch)], "".join(f"{i}\t{rel}\n" for i, rel in left))
        self._invalidate(operator)
        log.info("space restore user=%s batch=%s restored=%d skipped=%d", operator.name, batch.name, len(restored), len(skipped))
        return {"restored": restored, "skipped": skipped}

    def trash_purge(self, params: dict[str, Any]) -> dict[str, Any]:
        operator = self._operator(params)
        batch = self._batch(Path(operator.personal_root), str(params.get("batch_id") or ""))
        freed = space.tree_stats(batch).bytes
        _run(self._spawn_for(operator), DROP_SCRIPT, [str(batch)])
        self._invalidate(operator)
        log.info("space trash purge user=%s batch=%s freed=%d", operator.name, batch.name, freed)
        return {"freed_bytes": freed}

    def purge_expired(self) -> int:
        """清掉每个账号回收站里过期的批次，和不是按批次格式放进去的东西（防止拿回收站躲配额）。"""
        removed = 0
        cutoff = self.now() - space.TRASH_TTL_SEC
        for operator in self.node_ops.store.list_operators():
            trash = Path(operator.personal_root) / space.TRASH_DIR
            try:
                names = os.listdir(trash)
            except OSError:
                continue
            stale = [
                str(trash / name) for name in names
                if (parsed := space.parse_batch(name)) is None or parsed[0] < cutoff
            ]
            if not stale:
                continue
            try:
                _run(self._spawn_for(operator), DROP_SCRIPT, stale)
            except Exception:  # noqa: BLE001 — 一个账号失败不影响别人
                log.exception("trash purge failed user=%s", operator.name)
                continue
            removed += len(stale)
            self._invalidate(operator)
            log.info("space trash expired user=%s removed=%d", operator.name, len(stale))
        return removed


def admin_handlers(node_ops: Any, ops: SpaceOps | None = None) -> dict[str, Callable[[dict[str, Any]], Any]]:
    ops = ops or SpaceOps(node_ops)
    node_ops.space = ops
    return {
        "space_list": ops.list,
        "space_scan": ops.scan,
        "space_clean": ops.clean,
        "space_trash_list": ops.trash_list,
        "space_trash_restore": ops.trash_restore,
        "space_trash_purge": ops.trash_purge,
    }
