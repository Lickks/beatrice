"""按账号聚合服务端排障证据、以及「某天有哪些日志文件」的清单。

线上出问题时，同一个账号的证据散在四处：进程日志 ``logs/<role>-<日期>.log``、三个
per-operator daemon 日志（cc-mgr / codex / ssh helper）、以及客户端上报落盘的
``client-logs/<日期>/``。以前要 SSH 上机器逐个 ``docker exec`` + 翻文件，这个模块把它们
收成一次调用返回。

**对外一律用规范名**：``<归属>-<日期>.<扩展名>``。盘上的名字只对正在写它的进程负责——
daemon 当前文件不带日期（跟着日子改名会甩掉它的 fd）、客户端上报正文一律叫
``logs.jsonl``。文件一旦离开自己的目录，「归谁 / 哪一天」就只剩文件名能说明，所以
:func:`day_file_map` 在清单里就换成规范名，下载与导出沿用同一个。
"""

from __future__ import annotations

import json
import re
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from awb_common.logging_setup import (
    DAEMON_SUBSYSTEMS,
    daemon_current_log,
    log_file_name,
    parse_daily_name,
    parse_log_line,
)

#: 进程日志返回给管理端的行数上限。管理端是浏览器，一次塞太多只卡页面。
DEFAULT_LIMIT = 500
MAX_LIMIT = 5000

#: 单个 daemon 日志读取的尾部字节。这类日志可能兆级，只看最近一段。
MAX_DAEMON_TAIL_BYTES = 256 * 1024

#: 单个上传正文读取上限（与 client_logs.MAX_READ_BYTES 同量级，这里只取头部）。
_DEFAULT_SINCE_MS = 24 * 60 * 60 * 1000

#: 下载单个日志文件的字节上限：一个 32MB 的当天文件 + 归档全带上，控制面要把它 base64
#: 过 JSON，太大不划算，管理端也吃不消。
EXPORT_MAX_BYTES_PER_FILE = 64 * 1024 * 1024


def _data_dir(source: Any) -> Path:
    """接受 Path 或带 ``data_dir`` 的 Settings。应急路径只传 Path（不开数据库）。"""
    return Path(source) if isinstance(source, (str, Path)) else Path(source.data_dir)


def _log_dir(source: Any) -> Path:
    return _data_dir(source) / "logs"


def _log_files(source: Any) -> list[Path]:
    """进程日志文件，按时间正序（最旧在前）。

    含轮转出来的 ``.log.1`` / ``.log.2``：轮转后事故现场常常刚好落在旧档里，
    只读当前文件会把最关键的一段漏掉。
    """
    directory = _log_dir(source)
    if not directory.is_dir():
        return []
    files = [p for p in directory.glob("*.log*") if p.is_file()]
    files.sort(key=lambda p: (p.stat().st_mtime, p.name))
    return files


def _since_ms(since_ms: int | None) -> int:
    if since_ms is None or since_ms <= 0:
        return int(time.time() * 1000) - _DEFAULT_SINCE_MS
    return int(since_ms)


def _ts_ms(ts: str) -> int | None:
    """把 ``2026-09-14T12:34:56.789Z`` 转成 epoch ms。失败返回 None。"""
    try:
        from datetime import datetime, timezone

        dt = datetime.strptime(ts, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except (ValueError, TypeError):
        return None


def read_node_log(
    source: Any,
    operator: str,
    *,
    since_ms: int | None = None,
    until_ms: int | None = None,
    limit: int = DEFAULT_LIMIT,
) -> dict[str, Any]:
    """读进程日志里属于该账号的行。

    只保留 ``op=<operator>`` 的行；Traceback 这类不以记录头开头的续行挂到上一条
    记录上，免得堆栈被整段丢掉。``since_ms`` / ``until_ms`` 是左闭右开的时间窗
    （按天看时传当天的起止），``until_ms`` 缺省表示不设上界。
    """
    wanted = str(operator or "").strip()
    cutoff = _since_ms(since_ms)
    ceiling = int(until_ms) if until_ms else None
    capped = max(1, min(int(limit or DEFAULT_LIMIT), MAX_LIMIT))

    matched: list[dict[str, Any]] = []
    scanned = 0
    for path in _log_files(source):
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for raw in text.splitlines():
            scanned += 1
            parsed = parse_log_line(raw)
            if parsed is None:
                # 续行：挂到上一条已匹配的记录上。
                if matched:
                    matched[-1]["msg"] += "\n" + raw
                continue
            if parsed["operator"] != wanted:
                continue
            stamp = _ts_ms(parsed["ts"]) or 0
            if stamp and stamp < cutoff:
                continue
            if ceiling is not None and stamp and stamp >= ceiling:
                continue
            matched.append(
                {
                    "ts": parsed["ts"],
                    "tsMs": stamp,
                    "level": parsed["level"],
                    "logger": parsed["logger"],
                    "session": parsed["session"],
                    "msg": parsed["msg"],
                    "source": path.name,
                }
            )

    truncated = len(matched) > capped
    return {
        "lines": matched[-capped:],
        "scanned": scanned,
        "matched": len(matched),
        "truncated": truncated,
    }


def _daemon_entries(personal_root: Path) -> list[tuple[str, Path]]:
    """按子系统名列出该账号要看的 daemon 日志。

    每个子系统取两份：**当前文件**（daemon 正写的那份，可能刚被跨天清空）+ **最近一份
    按天归档**。daemon 日志按天归档后会越攒越多（30 天 × 3 个子系统），全带上会让诊断
    响应涨到几十 MB；排障要的是「现在 + 刚过去的这段」，够用即可。

    用 glob 而不是拼 ``<operator_id>.log``：awbctl 应急路径手上只有用户名、没有内部 id。
    """
    out: list[tuple[str, Path]] = []
    state = personal_root / "state"
    for label, _subdir in DAEMON_SUBSYSTEMS:
        directory = daemon_current_log(state, label).parent
        if not directory.is_dir():
            continue
        current = [p for p in sorted(directory.glob("*.log")) if parse_daily_name(p.name) is None]
        archives = [p for p in sorted(directory.glob("*.log")) if parse_daily_name(p.name) is not None]
        # 当前文件可能刚被跨天清空（0 字节），空的就跳过，保留最近归档。
        for path in current:
            if path.stat().st_size > 0:
                out.append((label, path))
        if archives:
            out.append((label, archives[-1]))
    return out


def read_service_log(
    source: Any,
    *,
    date: str | None = None,
    min_level: str | None = None,
    limit: int = DEFAULT_LIMIT,
) -> dict[str, Any]:
    """读某一天的**服务日志**（该节点所有进程日志），按级别过滤。

    与 :func:`read_node_log` 的区别：那个按 ``op=`` 收拢到一个账号，这个不按账号，
    用于「服务整体不对」时看全量。日期缺省是今天（UTC）——与文件命名同基准。
    """
    wanted_date = str(date or "").strip() or _date_key_now()
    level_floor = _LEVEL_ORDER.get(str(min_level or "info").strip().upper(), 0)
    capped = max(1, min(int(limit or DEFAULT_LIMIT), MAX_LIMIT))

    directory = _log_dir(source)
    matched: list[dict[str, Any]] = []
    for path in sorted(directory.glob("*.log*")) if directory.is_dir() else []:
        if not path.is_file() or parse_daily_name(path.name) != wanted_date:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for raw in text.splitlines():
            parsed = parse_log_line(raw)
            if parsed is None:
                if matched:
                    matched[-1]["msg"] += "\n" + raw
                continue
            if _LEVEL_ORDER.get(parsed["level"], 99) < level_floor:
                continue
            matched.append(
                {
                    "ts": parsed["ts"],
                    "level": parsed["level"],
                    "logger": parsed["logger"],
                    "operator": parsed["operator"],
                    "session": parsed["session"],
                    "msg": parsed["msg"],
                    "source": path.name,
                }
            )
    return {
        "date": wanted_date,
        "lines": matched[-capped:],
        "matched": len(matched),
        "truncated": len(matched) > capped,
    }


#: 级别高低序，用于 min_level 过滤。
_LEVEL_ORDER = {
    "DEBUG": 0, "INFO": 10, "WARNING": 20, "WARN": 20,
    "ERROR": 30, "CRITICAL": 40, "FATAL": 40,
}


def _date_key_now() -> str:
    import time as _time

    return _time.strftime("%Y-%m-%d", _time.gmtime())


def _daemon_reader(pairs: list[tuple[str, Path]]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for name, path in pairs:
        if not path.is_file():
            continue
        try:
            stat = path.stat()
        except OSError:
            continue
        rows.append(
            {
                "name": name,
                "path": str(path),
                "bytes": stat.st_size,
                "mtimeMs": int(stat.st_mtime * 1000),
                "text": _tail(path),
            }
        )
    return rows


def personal_root_for(source: Any, name: str) -> Path:
    """``<data_dir>/operators/<name>`` —— 与 store.ensure_personal_root 同口径。"""
    return _data_dir(source) / "operators" / str(name)


def read_daemon_logs_by_name(source: Any, name: str) -> list[dict[str, Any]]:
    """按用户名读 daemon 日志，不碰数据库（应急路径用）。"""
    return _daemon_reader(_daemon_entries(personal_root_for(source, name)))


def _blob(path: Path) -> dict[str, Any] | None:
    """读一个文件的原始字节（base64）给导出用。超上限或读不动返回 None。"""
    import base64

    try:
        size = path.stat().st_size
        if size <= 0 or size > EXPORT_MAX_BYTES_PER_FILE:
            return None
        data = path.read_bytes()
    except OSError:
        return None
    return {"name": path.name, "bytes": len(data), "b64": base64.b64encode(data).decode("ascii")}


def _safe_name(name: str) -> bool:
    return bool(re.match(r"^[A-Za-z0-9._-]+$", name or ""))


def _upload_dirs(source: Any, date: str) -> list[Path]:
    """``client-logs/<日期>/<编号>/`` 下这一天所有上报目录。"""
    root = _data_dir(source) / "client-logs" / date
    if not root.is_dir():
        return []
    return sorted(d for d in root.iterdir() if d.is_dir() and _safe_name(d.name))


def _upload_body(upload_dir: Path) -> Path | None:
    logs = upload_dir / "logs.jsonl"
    try:
        if logs.is_file() and logs.stat().st_size > 0:
            return logs
    except OSError:
        return None
    return None


def _upload_operator_id(upload_dir: Path) -> str:
    """上报落盘时记的 operator（存的是 **user_id**）。读不到就给空串。"""
    try:
        meta = json.loads((upload_dir / "meta.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    return str((meta or {}).get("operator") or "")


def _client_upload_files(
    source: Any,
    date: str,
    operator_ids: frozenset[str] | None,
) -> list[tuple[str, Path]]:
    """某一天要收的客户端上报正文文件，返回 ``(rel, path)``。

    目录结构是 ``client-logs/<日期>/<编号>/``，天然按天分。``operator_ids`` 给 ``None``
    表示全收；给集合则按 meta 里的 operator（**user_id**）过滤——一个账号可能在别的节点
    登录过，所以账号范围是按 id 筛，不是按本节点有没有这个账号。
    """
    out: list[tuple[str, Path]] = []
    for upload_dir in _upload_dirs(source, date):
        body = _upload_body(upload_dir)
        if body is None:
            continue
        if operator_ids is not None and _upload_operator_id(upload_dir) not in operator_ids:
            continue
        out.append((f"client/{upload_dir.name}/logs.jsonl", body))
    return out


def _today() -> str:
    return time.strftime("%Y-%m-%d", time.gmtime())


def day_file_map(
    source: Any,
    *,
    date: str,
    service: bool = False,
    operator_rows: Sequence[Any] = (),
    operator_ids: frozenset[str] | None = None,
) -> dict[str, dict[str, Any]]:
    """这一天**允许访问**的日志文件白名单：``{rel: {group, path, name, owner, kind}}``。

    - ``service``：收这一天的**进程日志**（``<归属>-<日期>.log`` 及其 ``.N``）。
    - ``operator_rows``：每个账号收它这一天的 **daemon** 日志。
    - ``operator_ids``：客户端上报按 **user_id** 筛（``None`` = 全收，空集 = 不收，集合 =
      指定账号）。上报可能落在账号归属之外的节点（用户在别的机器登录过），所以这一维要能
      独立表达，不能只看 ``operator_rows``。

    同一份原始文件只会出现在一个 ``rel`` 下，所以即便 scope 同时要服务与账号，也不会重复。

    ``name`` 是**规范下载名**（``<归属>-<日期>.<扩展名>``），与盘上的名字无关；``rel``
    是内部查表键，只在读文件时原样回传。``owner`` 是归属（服务角色或用户名）、``kind``
    是 ``service`` / ``daemon`` / ``client``——管理端按这一个面分类与展示。

    文件是靠**枚举**出来的，请求里的 ``rel`` 只当查表的键——不拿对端给的名字去拼路径，
    越界/猜测的名字自然查不到。
    """
    data = _data_dir(source)
    out: dict[str, dict[str, Any]] = {}

    if service:
        logs = data / "logs"
        for path in sorted(logs.glob("*.log*")) if logs.is_dir() else []:
            if not path.is_file() or not _safe_name(path.name):
                continue
            if parse_daily_name(path.name) != date:
                continue
            # 盘上就是规范名（``<归属>-<日期>.log``，续卷带 ``.N``），原样用。
            out[f"logs/{path.name}"] = {
                "group": "service",
                "path": path,
                "name": path.name,
                "owner": path.name.rsplit("-", 3)[0],
                "kind": "service",
            }

    # 归属映射：**两个键都要**。daemon 目录按用户名找（personal_root 末段），而客户端上报
    # 里存的归属是 ``ctx.operator.name``（控制面 user_id）——节点侧它是 operators.name 列，
    # 跟本地主键 ``.id``（``op_`` 前缀）不是一回事。漏一个键就会让上报的归属退化成裸 id。
    known: dict[str, str] = {}
    for row in operator_rows:
        username = _username(row)
        for key in (str(getattr(row, "id", "") or ""), str(getattr(row, "name", "") or "")):
            if key:
                known[key] = username
    today = _today()
    for operator_row in operator_rows:
        owner = _username(operator_row)
        for label, _subdir in DAEMON_SUBSYSTEMS:
            directory = daemon_state_dir_for(source, operator_row, label)
            if not directory.is_dir():
                continue
            archives: list[Path] = []
            current: list[Path] = []
            for path in sorted(directory.glob("*.log")):
                if not path.is_file() or not _safe_name(path.name):
                    continue
                dated = parse_daily_name(path.name)
                if dated is None:
                    current.append(path)
                elif dated == date:
                    archives.append(path)
            # 当前文件只承载**今天**的内容；查过去某天只该给归档。（daemon 跨天重启前，
            # 当前文件里也可能还躺着昨天的行，但那是同一份文件，按天切不开。）
            if date == today:
                # 现行名字是 ``<子系统>.log``；升级前进来的 ``<operator_id>.log`` 还没被
                # 迁移合并时，只取一份（否则同一份内容会以同一个规范名出现两次，下载时
                # 互相覆盖）。优先现行名，没有才退回那份遗留的。
                chosen = next((p for p in current if p.name == f"{label}.log"), None)
                if chosen is None and current:
                    chosen = current[0]
                if chosen is not None:
                    archives = archives + [chosen]
            for path in archives:
                out[f"state/{path.parent.name}/{path.name}"] = {
                    "group": label,
                    "path": path,
                    "name": log_file_name(owner, date, subsystem=label),
                    "owner": owner,
                    "kind": "daemon",
                }

    # ``operator_ids``：``None`` = 客户端上报**全收**（「全部归属」），空集 = 不收（只看
    # 服务日志），集合 = 按 user_id 筛到指定账号。
    for rel, path in _client_upload_files(source, date, operator_ids):
        code = rel.split("/")[1]
        # 归属优先用已知用户名；这是别的节点的账号时退回 id——文件仍要能下载。
        uploader = _upload_operator_id(path.parent)
        owner = known.get(uploader) or uploader or "client"
        out[rel] = {
            "group": "client",
            "path": path,
            "name": log_file_name(owner, date, subsystem=f"client-{code}", ext="jsonl"),
            "owner": owner,
            "kind": "client",
        }
    return out


def daemon_state_dir_for(source: Any, operator_row: Any, subsystem: str) -> Path:
    """该账号某个 daemon 的 ``state/<子系统>/`` 目录；没有 ``home_dir`` 时按用户名推。"""
    home_dir = str(getattr(operator_row, "home_dir", "") or "")
    root = Path(home_dir).parent if home_dir else personal_root_for(source, _username(operator_row))
    return daemon_current_log(root / "state", subsystem).parent


def list_day_files(
    source: Any,
    *,
    date: str,
    service: bool = False,
    operator_rows: Sequence[Any] = (),
    operator_ids: frozenset[str] | None = None,
) -> list[dict[str, Any]]:
    """这一天的日志文件清单（**不含正文**——列表不该把文件内容全读进来）。"""
    rows: list[dict[str, Any]] = []
    files = day_file_map(
        source, date=date, service=service, operator_rows=operator_rows, operator_ids=operator_ids
    )
    for rel, info in files.items():
        try:
            stat = info["path"].stat()
        except OSError:
            continue
        rows.append(
            {
                "rel": rel,
                "name": info["name"],
                "group": info["group"],
                "owner": info["owner"],
                "kind": info["kind"],
                "bytes": stat.st_size,
                "mtimeMs": int(stat.st_mtime * 1000),
            }
        )
    return rows


def read_day_file_bytes(
    source: Any,
    *,
    date: str,
    rel: str,
    service: bool = False,
    operator_rows: Sequence[Any] = (),
    operator_ids: frozenset[str] | None = None,
) -> dict[str, Any] | None:
    """读白名单里某个文件的**原始字节**（给单文件下载用）。

    与 :func:`collect_day_files` 同一份白名单，只是只取一个。超 ``EXPORT_MAX_BYTES_PER_FILE``
    或不在白名单都返回 None——单文件下载宁可报「过大」，也不该让管理端拉一个几百 MB 的响应。
    """
    files = day_file_map(
        source, date=date, service=service, operator_rows=operator_rows, operator_ids=operator_ids
    )
    info = files.get(str(rel or ""))
    if info is None:
        return None
    blob = _blob(info["path"])
    if blob is None:
        return None
    return {
        **blob,
        "name": info["name"],
        "group": info["group"],
        "owner": info["owner"],
        "kind": info["kind"],
        "rel": rel,
    }


def collect_day_files(
    source: Any,
    *,
    date: str,
    service: bool = False,
    operator_rows: Sequence[Any] = (),
    operator_ids: frozenset[str] | None = None,
) -> list[dict[str, Any]]:
    """收集**某一天**的原始日志文件（base64 正文），供管理端打包下载。

    与 :func:`list_day_files` 同一份白名单，只是这里连正文一起读出来（导出要留底）。
    单文件超过 ``EXPORT_MAX_BYTES_PER_FILE`` 的跳过。
    """
    out: list[dict[str, Any]] = []
    files = day_file_map(
        source, date=date, service=service, operator_rows=operator_rows, operator_ids=operator_ids
    )
    for rel, info in files.items():
        blob = _blob(info["path"])
        if blob is None:  # 空/超限/读不动
            continue
        out.append(
            {
                **blob,
                "name": info["name"],
                "group": info["group"],
                "owner": info["owner"],
                "kind": info["kind"],
                "rel": rel,
            }
        )
    return out


def daemon_log_paths(operator_row: Any) -> list[tuple[str, Path]]:
    """该 operator 三个 daemon 的 (子系统名, 当前日志路径)，给跨天归档用。"""
    home_dir = str(getattr(operator_row, "home_dir", "") or "")
    if not home_dir:
        return []
    state = Path(home_dir).parent / "state"
    return [(label, daemon_current_log(state, label)) for label, _subdir in DAEMON_SUBSYSTEMS]


def housekeep_daemon_logs(store: Any, *, retention_days: int = 30, now: Any = None) -> dict[str, int]:
    """把命名归一化 + 跨天归档并清理所有 operator 的 daemon 日志。

    daemon 自己持有 fd、只 append 不清空，服务端只能 copytruncate（见
    ``logging_setup.rotate_daemon_log``）。启动期跑一次，之后每天一次——容器重挂
    时启动这次会补上错过的跨天。

    这里**也要**做命名迁移：daemon spawn 时那次迁移只覆盖被起过的账号，长年不用的
    账号会一直留着升级前的 ``<operator_id>.log`` / ``helper.log``，一个目录里两种主干
    并存。放到启动期做一次，重启即全部归一，不必等用户去触发那个 daemon。
    """
    from awb_common.logging_setup import (
        DAEMON_SUBSYSTEMS,
        migrate_daemon_log_layout,
        prune_daemon_logs,
        rotate_daemon_log,
    )

    rotated = pruned = migrated = 0
    try:
        operators = store.list_operators()
    except Exception:  # noqa: BLE001 — 日志治理失败不该拦启动
        return {"rotated": 0, "pruned": 0, "migrated": 0}
    for operator in operators:
        home_dir = str(getattr(operator, "home_dir", "") or "")
        if not home_dir:
            continue
        state = Path(home_dir).parent / "state"
        for label, _subdir in DAEMON_SUBSYSTEMS:
            result = migrate_daemon_log_layout(
                state, label, legacy_archive_stem="helper" if label == "ssh-helper" else ""
            )
            migrated += result["adopted"] + result["archives"]
        for _label, path in daemon_log_paths(operator):
            if not path.is_file():
                continue
            if rotate_daemon_log(path, retention_days=retention_days, now=now) is not None:
                rotated += 1
            pruned += prune_daemon_logs(path.parent, retention_days=retention_days, now=now)
    return {"rotated": rotated, "pruned": pruned, "migrated": migrated}


def _tail(path: Path, max_bytes: int = MAX_DAEMON_TAIL_BYTES) -> str:
    try:
        size = path.stat().st_size
        with open(path, "rb") as fh:
            if size > max_bytes:
                fh.seek(size - max_bytes)
                fh.readline()  # 丢掉被截断的半行
            return fh.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


def _username(operator_row: Any) -> str:
    """取登录用户名。节点侧 Operator 有 :attr:`username` 属性；字典/裸串走兜底。"""
    if isinstance(operator_row, str):
        return operator_row
    prop = getattr(operator_row, "username", None)
    if isinstance(prop, str) and prop:
        return prop
    if isinstance(operator_row, dict):
        return str(operator_row.get("username") or operator_row.get("name") or "")
    return str(getattr(operator_row, "name", "") or "")
