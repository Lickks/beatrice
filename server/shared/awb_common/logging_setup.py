"""服务端统一的日志初始化。

在这之前，``server/`` 里没有任何一处配置 root logger：``awb.*`` 只有
``logging.getLogger(...)``，没有 handler、没有级别，所以 30 多处 ``log.info``
一条都没输出过（uvicorn 只配自己的三个 logger，root 是空的）。这个模块把根补齐。

行格式（``operator_diagnostics`` 按它反解，改动要同步 ``parse_log_line``）::

    2026-09-14T12:34:56.789Z INFO  awb.rpc op=alice sess=s_9f2 message

- 时间戳固定 UTC + ``Z``：节点、控制面、客户端可能不在同一时区，对时间线必须同基准。
- ``op=`` / ``sess=`` 只在上下文里有时出现，由 :mod:`awb_common.log_context` 决定。
- 人类可读是为了 ``docker logs`` 直接看；固定前缀是为了 ``grep 'op=alice'`` 和
  诊断页能程序化过滤，不必上 JSON。

同时写 stdout 和 ``<data_dir>/logs/<role>.log``：stdout 供 ``docker logs`` 用，
文件供容器重建后回查、供诊断页聚合读。
"""

from __future__ import annotations

import logging
import os
import re
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

from awb_common import log_context

#: 单份日志文件大小上限与保留份数。32MB × 5 对排障足够，且不会撑爆 /data volume。
MAX_LOG_BYTES = 32 * 1024 * 1024
LOG_BACKUP_COUNT = 5

#: 解析一行日志用的正则，与 AwbFormatter 的格式一一对应。
_LOG_LINE_RE = re.compile(
    r"^(?P<ts>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) "
    r"(?P<level>[A-Z]+) +"
    r"(?P<logger>\S+) "
    r"(?:op=(?P<operator>\S+) )?"
    r"(?:sess=(?P<session>\S+) )?"
    r"(?P<msg>.*)$"
)


class AwbFormatter(logging.Formatter):
    """UTC 毫秒时间戳 + 固定前缀 + operator/session 关联键。"""

    default_time_format = "%Y-%m-%dT%H:%M:%S"

    def formatTime(self, record: logging.LogRecord, datefmt: str | None = None) -> str:  # noqa: N802
        import time as _time

        stamp = _time.gmtime(record.created)
        base = _time.strftime(self.default_time_format, stamp)
        return f"{base}.{int(record.msecs):03d}Z"

    def format(self, record: logging.LogRecord) -> str:
        ctx = ""
        operator = getattr(record, "operator", None)
        session = getattr(record, "session", None)
        if operator:
            ctx += f"op={operator} "
        if session:
            ctx += f"sess={session} "
        record.context_prefix = ctx
        return super().format(record)


class ContextFilter(logging.Filter):
    """把 contextvar 里的 operator/session 挂到 record 上，供 formatter 取。"""

    def filter(self, record: logging.LogRecord) -> bool:
        if not getattr(record, "operator", None):
            record.operator = log_context.current_operator()
        if not getattr(record, "session", None):
            record.session = log_context.current_session()
        return True


_FORMAT = "%(asctime)s %(levelname)s %(name)s %(context_prefix)s%(message)s"


def log_dir(settings: Any) -> Path:
    return Path(settings.data_dir) / "logs"


def log_file_path(settings: Any, role: str) -> Path:
    return log_dir(settings) / f"{role}.log"


def normalize_level(raw: str | int | None) -> int:
    if isinstance(raw, int):
        return raw
    name = str(raw or "info").strip().upper()
    level = logging.getLevelName(name)
    return level if isinstance(level, int) else logging.INFO


def parse_log_line(line: str) -> dict[str, str] | None:
    """把一行日志拆成 ts/level/logger/operator/session/msg。

    不符合格式的行（Traceback 续行、别的进程混进同一文件）返回 None，
    调用方按「上一行的续行」处理。
    """
    match = _LOG_LINE_RE.match(line.rstrip("\n"))
    if not match:
        return None
    groups = match.groupdict()
    return {
        "ts": groups["ts"],
        "level": groups["level"],
        "logger": groups["logger"],
        "operator": groups["operator"] or "",
        "session": groups["session"] or "",
        "msg": groups["msg"],
    }


def _remove_awb_handlers(root: logging.Logger) -> None:
    """卸掉本模块装的 handler 并 close。

    close 是必须的：文件 handler 不关会占着 fd，Windows 上文件删不掉、Linux 上
    reconfigure 时旧 fd 泄漏。见 test_logging_setup 的 teardown。
    """
    for handler in [h for h in list(root.handlers) if getattr(h, "_awb_handler", False)]:
        root.removeHandler(handler)
        try:
            handler.close()
        except Exception:  # noqa: BLE001
            pass


def reset_logging() -> None:
    """测试与热重配用：卸掉本模块装的 handler，不改 root 级别。"""
    _remove_awb_handlers(logging.getLogger())


def configure_logging(settings: Any, role: str, *, force: bool = False) -> None:
    """配置 root logger。幂等：重复调用只替换本模块装的 handler。"""
    level = normalize_level(getattr(settings, "log_level", None))

    root = logging.getLogger()
    root.setLevel(level)
    _remove_awb_handlers(root)

    formatter = AwbFormatter(_FORMAT)
    context_filter = ContextFilter()

    stream = logging.StreamHandler(sys.stderr)
    stream.setFormatter(formatter)
    stream.addFilter(context_filter)
    stream._awb_handler = True  # type: ignore[attr-defined]
    root.addHandler(stream)

    directory = log_dir(settings)
    try:
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(directory, 0o700)
        path = log_file_path(settings, role)
        file_handler = RotatingFileHandler(
            path,
            maxBytes=MAX_LOG_BYTES,
            backupCount=LOG_BACKUP_COUNT,
            encoding="utf-8",
        )
        file_handler.setFormatter(formatter)
        file_handler.addFilter(context_filter)
        file_handler._awb_handler = True  # type: ignore[attr-defined]
        root.addHandler(file_handler)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except OSError:
        # 落盘失败不该让整个服务起不来：stdout 那条路还在，照样能从 docker logs 看。
        logging.getLogger("awb.logging").warning(
            "file log handler unavailable at %s; stdout only", directory
        )

    # uvicorn 只在自己那三个 logger 上装 handler；让它们汇进 root，
    # 免得启动横幅/访问日志与 awb.* 两种格式并存。
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access", "awb"):
        logger = logging.getLogger(name)
        logger.handlers = []
        logger.propagate = True

    _ = force  # 保留参数以显式表达「强制重配」，当前实现本就无条件重配
