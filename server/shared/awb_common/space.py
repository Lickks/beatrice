"""空间清理的判定：清理项目清单、保护名单、类别标签、目录统计。

节点按这一份判定能删什么、执行前再判定一次；控制面拿清单给管理端展示、校验参数。
路径一律是相对账号个人目录（``personal_root``）的 POSIX 路径，比如 ``home/tmp/x``。

这里只读不写：统计、扫描都以 root 身份 ``lstat``，不跟随软链。删除由节点以账号自己的
身份执行（``awb_node.space_ops``）。
"""

from __future__ import annotations

import os
import re
import stat
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

#: 回收站：每张清理单一批，目录名 ``<创建时间戳>-<清理单 id>``，72 小时后由节点清空
TRASH_DIR = "home/.beatrice-trash"
TRASH_TTL_SEC = 72 * 3600
_BATCH_RE = re.compile(r"^(\d{10})-([A-Za-z0-9_-]{1,80})$")

#: 这些路径（及其下面的一切）任何入口都删不掉，值是原因：会话记录和回退要用的、回收站本身、凭证
PROTECTED_PREFIXES: dict[str, str] = {
    "state": "session",
    "home/.xdt-server": "session",
    TRASH_DIR: "trash",
    "home/.ssh": "credential",
    "home/.gnupg": "credential",
    "home/.netrc": "credential",
    "home/.git-credentials": "credential",
    "home/.config/gh": "credential",
    "home/.docker/config.json": "credential",
}
#: home 下路径里任何一段叫这些名字就受保护：账号的 Claude / Codex / Agents 配置。
#: 工作区里的同名目录是项目文件，不在此列。
PROTECTED_NAMES = frozenset({".claude", ".codex", ".agents"})
#: 只能进去、不能整个删的容器目录
ROOTS = ("", "home", "workspaces")
_WORKSPACE_RE = re.compile(r"^workspaces/[^/]+$")
#: 工作区里能重新生成的目录
REGENERABLE_NAMES = frozenset({"node_modules", ".venv", "__pycache__", ".pytest_cache", ".next", ".turbo"})
_CORE_RE = re.compile(r"^core(\.\d+)?$")
_ET_CORE = 4

#: 清理项目清单。``roots`` 是整目录清的包下载缓存；``days`` 是默认的「多少天没改」
CATALOG: tuple[dict[str, Any], ...] = (
    {"key": "claude_task_output", "label": "Claude 后台任务输出", "group": "临时文件", "risk": "low", "default": True, "days": 3},
    {"key": "tmp_other", "label": "其它临时文件", "group": "临时文件", "risk": "low", "default": True, "days": 3},
    {"key": "core_dumps", "label": "core dump", "group": "临时文件", "risk": "low", "default": True, "days": None},
    {"key": "cache_npm", "label": "npm", "group": "包下载缓存", "risk": "medium", "default": False, "days": None,
     "roots": ("home/.npm/_cacache", "home/.npm/_npx")},
    {"key": "cache_bun", "label": "bun", "group": "包下载缓存", "risk": "medium", "default": False, "days": None,
     "roots": ("home/.bun/install/cache",)},
    {"key": "cache_pip", "label": "pip", "group": "包下载缓存", "risk": "medium", "default": False, "days": None,
     "roots": ("home/.cache/pip",)},
    {"key": "cache_uv", "label": "uv", "group": "包下载缓存", "risk": "medium", "default": False, "days": None,
     "roots": ("home/.cache/uv",)},
    {"key": "cache_go", "label": "go", "group": "包下载缓存", "risk": "medium", "default": False, "days": None,
     "roots": ("home/.cache/go-build", "home/go/pkg/mod/cache/download")},
    {"key": "cache_electron", "label": "electron", "group": "包下载缓存", "risk": "medium", "default": False, "days": None,
     "roots": ("home/.cache/electron",)},
    {"key": "workspace_regenerable", "label": "node_modules、.venv 等可重新生成的目录", "group": "工作区",
     "risk": "medium", "default": False, "days": 30},
)
CATALOG_BY_KEY = {item["key"]: item for item in CATALOG}
CACHE_ROOTS = tuple(root for item in CATALOG for root in item.get("roots", ()))
LOW_RISK_KEYS = frozenset(item["key"] for item in CATALOG if item["risk"] == "low")
#: 一项最多回多少条路径给管理端（按大小排），总量和条数照样是全的
PATHS_SHOWN = 1000
TOP_FILES = 20


class SpaceError(ValueError):
    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.code = code


def normalize_rel(raw: Any) -> str:
    """校验并规范化一条相对路径；``..``、绝对路径、换行一律拒绝（``space_path_invalid``）。"""
    text = str(raw if raw is not None else "")
    if text.startswith("/") or "\n" in text or "\0" in text or "\\" in text:
        raise SpaceError(f"invalid path: {text!r}", "space_path_invalid")
    parts = [part for part in text.split("/") if part]
    if any(part in (".", "..") for part in parts):
        raise SpaceError(f"invalid path: {text!r}", "space_path_invalid")
    return "/".join(parts)


def normalize_items(raw: Any) -> dict[str, dict[str, Any]]:
    """``{项目 key: {"days": N}}``；未知项目、天数不是正整数直接报错。"""
    if not isinstance(raw, dict) or not raw:
        raise SpaceError("items must be a non-empty object", "space_items_invalid")
    out: dict[str, dict[str, Any]] = {}
    for key, params in raw.items():
        item = CATALOG_BY_KEY.get(str(key))
        if item is None:
            raise SpaceError(f"unknown cleanup item: {key}", "space_items_invalid")
        params = params if isinstance(params, dict) else {}
        entry: dict[str, Any] = {}
        if item["days"] is not None:
            days = params.get("days", item["days"])
            if isinstance(days, bool) or not isinstance(days, int) or days < 1:
                raise SpaceError(f"{key}: days must be a positive integer", "space_items_invalid")
            entry["days"] = days
        out[item["key"]] = entry
    return out


def _under(rel: str, prefix: str) -> bool:
    return rel == prefix or rel.startswith(prefix + "/")


def protect_reason(rel: str) -> str | None:
    """这条路径为什么不能删：``root`` 容器目录 / ``session`` / ``trash`` / ``credential`` /
    ``agent_config`` / ``contains``（删它会连带删到受保护的东西）；能删返回 None。

    只看路径；目录里藏着 home 下的 ``.claude`` 这类要另看 ``TreeStats.has_protected``。
    """
    if rel in ROOTS:
        return "root"
    for prefix, reason in PROTECTED_PREFIXES.items():
        if _under(rel, prefix):
            return reason
    if _under(rel, "home") and any(part in PROTECTED_NAMES for part in rel.split("/")):
        return "agent_config"
    if any(prefix.startswith(rel + "/") for prefix in PROTECTED_PREFIXES):
        return "contains"
    return None


def is_protected(rel: str) -> bool:
    return protect_reason(rel) is not None


def is_workspace_root(rel: str) -> bool:
    """``workspaces/<名字>``：勾它 = 清空里面的东西，工作区本身和会话留着。"""
    return bool(_WORKSPACE_RE.match(rel))


def tag_of(rel: str) -> str:
    if is_protected(rel):
        return "protected"
    if is_workspace_root(rel):
        return "workspace"
    if _under(rel, "home/tmp"):
        return "tmp"
    if any(_under(rel, root) for root in CACHE_ROOTS):
        return "cache"
    if rel.startswith("workspaces/") and any(part in REGENERABLE_NAMES for part in rel.split("/")):
        return "regenerable"
    return "user"


# ---------------------------------------------------------------------------
# 目录统计
# ---------------------------------------------------------------------------


@dataclass
class TreeStats:
    bytes: int = 0
    newest: float = 0.0
    #: 子树里有受保护名字的条目（``.claude`` 之类），整个目录就不能删
    has_protected: bool = False


def tree_stats(path: Path, *, skip_names: frozenset[str] = frozenset()) -> TreeStats:
    """子树总字节、最新修改时间；不跟随软链。``skip_names`` 的目录只计大小不计时间。"""
    out = TreeStats()
    try:
        st = os.lstat(path)
    except OSError:
        return out
    out.newest = st.st_mtime
    if not stat.S_ISDIR(st.st_mode):
        out.bytes = st.st_size
        return out
    stack: list[tuple[str, bool]] = [(str(path), True)]
    while stack:
        current, count_time = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            try:
                est = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if not stat.S_ISDIR(est.st_mode):
                out.bytes += est.st_size  # 和配额统计同一口径：只算文件，不算目录项
            if count_time and est.st_mtime > out.newest and entry.name not in skip_names:
                out.newest = est.st_mtime
            if entry.name in PROTECTED_NAMES:
                out.has_protected = True
            if stat.S_ISDIR(est.st_mode):
                stack.append((entry.path, count_time and entry.name not in skip_names))
    return out


def tree_stats_levels(path: Path, depth: int) -> dict[str, TreeStats]:
    """走一遍子树，返回 ``path`` 和它往下 ``depth`` 层里每个目录的统计（口径同 ``tree_stats``）。"""
    try:
        st = os.lstat(path)
    except OSError:
        return {str(path): TreeStats()}
    if not stat.S_ISDIR(st.st_mode):
        return {str(path): TreeStats(bytes=st.st_size, newest=st.st_mtime)}
    # 广度优先记下每个目录和它的父目录下标，倒着把子目录合进父目录
    dirs: list[tuple[str, int, int]] = [(str(path), -1, 0)]
    acc = [TreeStats(newest=st.st_mtime)]
    i = 0
    while i < len(dirs):
        current, _parent, level = dirs[i]
        own = acc[i]
        try:
            entries = list(os.scandir(current))
        except OSError:
            entries = []
        for entry in entries:
            try:
                est = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if est.st_mtime > own.newest:
                own.newest = est.st_mtime
            if entry.name in PROTECTED_NAMES:
                own.has_protected = True
            if stat.S_ISDIR(est.st_mode):
                dirs.append((entry.path, i, level + 1))
                acc.append(TreeStats(newest=est.st_mtime))
            else:
                own.bytes += est.st_size
        i += 1
    for j in range(len(dirs) - 1, 0, -1):
        child, parent = acc[j], acc[dirs[j][1]]
        parent.bytes += child.bytes
        parent.newest = max(parent.newest, child.newest)
        parent.has_protected = parent.has_protected or child.has_protected
    return {dirs[j][0]: acc[j] for j in range(len(dirs)) if dirs[j][2] <= depth}


class _StatsCache:
    """浏览用的目录统计缓存。算一个目录时顺手把往下三层的目录都记下，展开文件树不再重算。"""

    LEVELS = 3
    MAX_ITEMS = 200_000

    def __init__(self, ttl: float = 600.0) -> None:
        self.ttl = ttl
        self._lock = threading.Lock()
        self._items: dict[str, tuple[float, TreeStats]] = {}

    def get(self, path: Path) -> TreeStats:
        key, now = str(path), time.monotonic()
        with self._lock:
            hit = self._items.get(key)
            if hit and now - hit[0] <= self.ttl:
                return hit[1]
        levels = tree_stats_levels(path, self.LEVELS)
        with self._lock:
            if len(self._items) + len(levels) > self.MAX_ITEMS:
                self._items.clear()
            for k, v in levels.items():
                self._items[k] = (now, v)
        return levels[key]

    def drop(self, path: Path) -> None:
        """这个目录和它下面的统计作废（管理端点了刷新）。"""
        prefix = str(path).rstrip("/") + "/"
        with self._lock:
            for key in [k for k in self._items if k == str(path) or k.startswith(prefix)]:
                del self._items[key]

    def clear(self) -> None:
        with self._lock:
            self._items.clear()


STATS_CACHE = _StatsCache()


def list_dir(root: Path, rel: str, *, readonly: bool = False, refresh: bool = False) -> dict[str, Any]:
    """列一层：每个子项的大小、修改时间、类别、能不能删和不能删的原因，按大小从大到小。"""
    target = root / rel if rel else root
    if not target.is_dir() or target.is_symlink():
        raise SpaceError(f"not a directory: {rel or '/'}", "space_path_missing")
    if refresh:
        STATS_CACHE.drop(target)
    entries = []
    for entry in os.scandir(target):
        child = f"{rel}/{entry.name}" if rel else entry.name
        try:
            st = entry.stat(follow_symlinks=False)
        except OSError:
            continue
        kind = "dir" if stat.S_ISDIR(st.st_mode) else "link" if stat.S_ISLNK(st.st_mode) else "file"
        stats = STATS_CACHE.get(Path(entry.path)) if kind == "dir" else None
        size = stats.bytes if stats else st.st_size
        reason = None if readonly else protect_reason(child)
        if reason is None and not readonly and stats and stats.has_protected and _under(child, "home"):
            reason = "contains"
        tag = "readonly" if readonly else "protected" if reason else tag_of(child)
        entries.append({
            "name": entry.name, "path": child, "type": kind, "bytes": size, "mtime": int(st.st_mtime),
            "tag": tag, "protected": readonly or reason is not None, "reason": reason,
        })
    entries.sort(key=lambda e: (-e["bytes"], e["name"]))
    return {"path": rel, "entries": entries}


# ---------------------------------------------------------------------------
# 扫描：清理项目 → 候选单元
# ---------------------------------------------------------------------------


@dataclass
class Unit:
    rel: str
    bytes: int


@dataclass
class ItemScan:
    units: list[Unit] = field(default_factory=list)

    @property
    def bytes(self) -> int:
        return sum(u.bytes for u in self.units)

    def view(self) -> dict[str, Any]:
        units = sorted(self.units, key=lambda u: -u.bytes)
        return {"bytes": self.bytes, "count": len(units), "paths": [u.rel for u in units[:PATHS_SHOWN]]}


def _children(root: Path, rel: str) -> list[str]:
    try:
        return sorted(f"{rel}/{e.name}" for e in os.scandir(root / rel))
    except OSError:
        return []


def _is_dir(path: Path) -> bool:
    try:
        return stat.S_ISDIR(os.lstat(path).st_mode)
    except OSError:
        return False


def _aged(root: Path, rels: Iterable[str], cutoff: float) -> list[Unit]:
    out = []
    for rel in rels:
        if is_protected(rel):
            continue
        st = tree_stats(root / rel)
        if st.newest and st.newest < cutoff and not st.has_protected:
            out.append(Unit(rel, st.bytes))
    return out


def _claude_task_units(root: Path, cutoff: float) -> list[Unit]:
    # tmp/claude-<uid>/<项目>/<会话>/：按会话一级判定
    rels: list[str] = []
    for top in _children(root, "home/tmp"):
        if not top.rsplit("/", 1)[-1].startswith("claude-") or not _is_dir(root / top):
            continue
        for project in _children(root, top):
            rels.extend(_children(root, project) if _is_dir(root / project) else [project])
    return _aged(root, rels, cutoff)


def _tmp_other_units(root: Path, cutoff: float) -> list[Unit]:
    rels = [rel for rel in _children(root, "home/tmp") if not rel.rsplit("/", 1)[-1].startswith("claude-")]
    return _aged(root, rels, cutoff)


def _is_core_dump(path: str) -> bool:
    try:
        with open(path, "rb") as fh:
            head = fh.read(18)
    except OSError:
        return False
    return len(head) == 18 and head[:4] == b"\x7fELF" and int.from_bytes(head[16:18], "little" if head[5] == 1 else "big") == _ET_CORE


def _walk_files(root: Path) -> Iterable[tuple[str, os.stat_result]]:
    """整个个人目录里不受保护的普通文件（受保护的子树不进去）。"""
    stack = [""]
    while stack:
        rel = stack.pop()
        try:
            entries = list(os.scandir(root / rel if rel else root))
        except OSError:
            continue
        for entry in entries:
            child = f"{rel}/{entry.name}" if rel else entry.name
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISDIR(st.st_mode):
                if protect_reason(child) in (None, "root", "contains"):
                    stack.append(child)
            elif stat.S_ISREG(st.st_mode):
                yield child, st


def _workspace_units(root: Path, cutoff: float) -> list[Unit]:
    out: list[Unit] = []
    for ws in _children(root, "workspaces"):
        if not _is_dir(root / ws):
            continue
        if tree_stats(root / ws, skip_names=REGENERABLE_NAMES).newest >= cutoff:
            continue  # 工作区最近还在改
        stack = [ws]
        while stack:
            rel = stack.pop()
            for child in _children(root, rel):
                name = child.rsplit("/", 1)[-1]
                if not _is_dir(root / child):
                    continue
                if name in REGENERABLE_NAMES:
                    out.append(Unit(child, tree_stats(root / child).bytes))
                else:
                    stack.append(child)
    return out


def scan_items(root: Path, items: dict[str, dict[str, Any]], *, now: float | None = None) -> dict[str, ItemScan]:
    """按清理项目判定候选单元。执行清理前节点用同一个函数再判一次。"""
    now = time.time() if now is None else now
    out: dict[str, ItemScan] = {}
    core_wanted = "core_dumps" in items
    for key, params in items.items():
        item = CATALOG_BY_KEY[key]
        cutoff = now - int(params.get("days") or 0) * 86400
        if key == "claude_task_output":
            out[key] = ItemScan(_claude_task_units(root, cutoff))
        elif key == "tmp_other":
            out[key] = ItemScan(_tmp_other_units(root, cutoff))
        elif key == "workspace_regenerable":
            out[key] = ItemScan(_workspace_units(root, cutoff))
        elif "roots" in item:
            units = [Unit(r, tree_stats(root / r).bytes) for r in item["roots"] if _is_dir(root / r)]
            out[key] = ItemScan(units)
    if core_wanted:
        out["core_dumps"] = ItemScan([
            Unit(rel, st.st_size) for rel, st in _walk_files(root)
            if _CORE_RE.match(rel.rsplit("/", 1)[-1]) and _is_core_dump(str(root / rel))
        ])
    # 同一个单元只算一次（core dump 可能落在临时目录里）
    seen: set[str] = set()
    for scan in out.values():
        scan.units = [u for u in scan.units if not (u.rel in seen or seen.add(u.rel))]
    return out


def top_files(root: Path, limit: int = TOP_FILES) -> list[dict[str, Any]]:
    import heapq

    best = heapq.nlargest(limit, _walk_files(root), key=lambda pair: pair[1].st_size)
    return [{"path": rel, "bytes": st.st_size, "mtime": int(st.st_mtime), "tag": tag_of(rel)} for rel, st in best]


# ---------------------------------------------------------------------------
# 执行前的逐条检查
# ---------------------------------------------------------------------------


def expand_path(root: Path, rel: str) -> list[str]:
    """按路径清理时，工作区根目录换成它下面的每一项（清空工作区，目录本身留着）。"""
    if is_workspace_root(rel) and _is_dir(root / rel):
        return _children(root, rel)
    return [rel]


def has_symlink_parent(root: Path, rel: str) -> bool:
    """路径中间有软链：顺着它会删到别处去。"""
    current = root
    for part in rel.split("/")[:-1]:
        current = current / part
        try:
            if stat.S_ISLNK(os.lstat(current).st_mode):
                return True
        except OSError:
            return False
    return False


def open_paths(uid: int, proc_root: str = "/proc") -> set[str]:
    """这个 uid 的进程当前打开着的文件。"""
    out: set[str] = set()
    try:
        pids = [p for p in os.listdir(proc_root) if p.isdigit()]
    except OSError:
        return out
    for pid in pids:
        base = f"{proc_root}/{pid}"
        try:
            if os.stat(base).st_uid != uid:
                continue
            fds = os.listdir(f"{base}/fd")
        except OSError:
            continue
        for fd in fds:
            try:
                target = os.readlink(f"{base}/fd/{fd}")
            except OSError:
                continue
            if target.startswith("/"):
                out.add(target)
    return out


def in_use(abs_path: str, opened: set[str]) -> bool:
    prefix = abs_path.rstrip("/") + "/"
    return any(path == abs_path or path.startswith(prefix) for path in opened)


def batch_name(order_id: str, now: float | None = None) -> str:
    return f"{int(time.time() if now is None else now):010d}-{order_id}"


def parse_batch(name: str) -> tuple[int, str] | None:
    match = _BATCH_RE.match(name)
    return (int(match.group(1)), match.group(2)) if match else None
