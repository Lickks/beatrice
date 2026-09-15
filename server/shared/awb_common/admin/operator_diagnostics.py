"""按账号聚合服务端排障证据。

线上出问题时，同一个账号的证据散在四处：进程日志 ``logs/<role>.log``、三个
per-operator daemon 日志（cc-mgr / codex / ssh helper）、以及客户端上报落盘的
``client-logs/``。以前要 SSH 上机器逐个 ``docker exec`` + 翻文件，这个模块把它们
收成一次调用返回。

进程日志按 ``op=<用户名>`` 过滤后解析成结构化行（见 ``logging_setup.parse_log_line``），
时间戳是统一的 UTC；daemon 日志是子进程自己写的、格式各异且**没有时间戳**，
所以原样按尾部返回，由调用方分栏展示，不混进时间线假装有序。
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from awb_common.logging_setup import parse_daily_name, parse_log_line

#: 进程日志返回给管理端的行数上限。管理端是浏览器，一次塞太多只卡页面。
DEFAULT_LIMIT = 500
MAX_LIMIT = 5000

#: 单个 daemon 日志读取的尾部字节。这类日志可能兆级，只看最近一段。
MAX_DAEMON_TAIL_BYTES = 256 * 1024

#: 单个上传正文读取上限（与 client_logs.MAX_READ_BYTES 同量级，这里只取头部）。
_DEFAULT_SINCE_MS = 24 * 60 * 60 * 1000

#: 导出单天日志时单个文件的读取上限。诊断是「看」，导出是「留底」，仍要有闸：
#: 一个 32MB 的当天文件 + 归档全带上，控制面要把它 base64 过 JSON，太大不划算。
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
    for label, subdir in (("cc-mgr", "ccmgr"), ("codex", "codex")):
        directory = state / subdir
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
    helper_current = state / "ssh" / "helper.log"
    if helper_current.is_file() and helper_current.stat().st_size > 0:
        out.append(("ssh-helper", helper_current))
    helper_archives = [
        p for p in sorted((state / "ssh").glob("*.log")) if parse_daily_name(p.name) is not None
    ]
    if helper_archives:
        out.append(("ssh-helper", helper_archives[-1]))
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


def collect_day_files(
    source: Any,
    *,
    date: str,
    operator_row: Any | None = None,
) -> list[dict[str, Any]]:
    """收集**某一天**的原始日志文件，供管理端打包下载。

    - ``operator_row`` 为空：这一天的**服务进程日志**（``<role>-<日期>.log`` 及其 ``.N``）。
    - ``operator_row`` 给了：该账号**这一天**的 daemon 日志——归档 ``<stem>-<日期>.log``，
      加上当前文件（它承载的就是当天内容；daemon 只 append、跨天才归档）。

    只认指定日期：与页面「按天看」同一把尺子，不会像以前那样把跨天的归档混进来。
    """
    if operator_row is None:
        wanted = f"-{date}.log"
        return [
            blob
            for path in sorted(_log_dir(source).glob("*.log*"))
            if path.is_file() and wanted in path.name
            for blob in [_blob(path)]
            if blob is not None
        ]

    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for label, path in daemon_log_paths(operator_row):
        directory = path.parent
        if not directory.is_dir():
            continue
        # 归档：<stem>-<日期>.log；当前文件也带上（当天内容）。
        for candidate in sorted(directory.glob("*.log")):
            is_archive = parse_daily_name(candidate.name) == date
            is_current = parse_daily_name(candidate.name) is None
            if not (is_archive or is_current):
                continue
            if candidate.name in seen:
                continue
            seen.add(candidate.name)
            blob = _blob(candidate)
            if blob is not None:
                out.append({**blob, "group": label})
    return out


def daemon_log_paths(operator_row: Any) -> list[tuple[str, Path]]:
    """该 operator 三个 daemon 的 (子系统名, 当前日志路径)。

    子系统名用于归档命名（``ccmgr-<日期>.log``）与诊断页展示；当前文件名是 operator id。
    """
    op_id = str(getattr(operator_row, "id", "") or "")
    home_dir = str(getattr(operator_row, "home_dir", "") or "")
    if not home_dir:
        return []
    state = Path(home_dir).parent / "state"
    return [
        ("ccmgr", state / "ccmgr" / f"{op_id}.log"),
        ("codex", state / "codex" / f"{op_id}.log"),
        ("helper", state / "ssh" / "helper.log"),
    ]


def housekeep_daemon_logs(store: Any, *, retention_days: int = 30, now: Any = None) -> dict[str, int]:
    """跨天归档并清理所有 operator 的 daemon 日志。

    daemon 自己持有 fd、只 append 不清空，服务端只能 copytruncate（见
    ``logging_setup.rotate_daemon_log``）。启动期跑一次，之后每天一次——容器重挂
    时启动这次会补上错过的跨天。
    """
    from awb_common.logging_setup import prune_daemon_logs, rotate_daemon_log

    rotated = pruned = 0
    try:
        operators = store.list_operators()
    except Exception:  # noqa: BLE001 — 日志治理失败不该拦启动
        return {"rotated": 0, "pruned": 0}
    for operator in operators:
        for label, path in daemon_log_paths(operator):
            if not path.is_file():
                continue
            if rotate_daemon_log(path, label=label, retention_days=retention_days, now=now) is not None:
                rotated += 1
            pruned += prune_daemon_logs(path.parent, retention_days=retention_days, now=now)
    return {"rotated": rotated, "pruned": pruned}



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


def read_daemon_logs(source: Any, operator_row: Any) -> list[dict[str, Any]]:
    """按 operator 行读 daemon 日志（管理端路径，行里有 home_dir）。"""
    home_dir = str(getattr(operator_row, "home_dir", "") or "")
    if home_dir:
        personal_root = Path(home_dir).parent
    else:
        # 没有 home_dir 的老数据：退回按用户名推 personal_root。
        personal_root = personal_root_for(source, _username(operator_row))
    return _daemon_reader(_daemon_entries(personal_root))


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


def collect(
    source: Any,
    store: Any,
    operator_row: Any,
    *,
    since_ms: int | None = None,
    until_ms: int | None = None,
    limit: int = DEFAULT_LIMIT,
) -> dict[str, Any]:
    """聚合一次诊断所需的服务端证据。

    ``operator_row`` 传**已解析的 Operator**（而不是一个名字）：调用方用 user_id 或
    用户名解析出它之后，这里才有 ``username``（日志按它过滤）与 ``id``（客户端上报
    存的是 user_id，两者不能混）。
    """
    if operator_row is None:
        return {"operator": "", "found": False, "generatedAtMs": int(time.time() * 1000)}
    username = _username(operator_row)
    node_log = read_node_log(source, username, since_ms=since_ms, until_ms=until_ms, limit=limit)
    return {
        "operator": username,
        "operatorId": str(getattr(operator_row, "id", "") or ""),
        "found": True,
        "generatedAtMs": int(time.time() * 1000),
        "sinceMs": _since_ms(since_ms),
        "nodeLog": node_log,
        "daemons": read_daemon_logs(source, operator_row),
    }
