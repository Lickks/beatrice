"""服务端日志的落盘与轮转策略——**全仓唯一一份**。

在这之前 ``server/`` 里没有任何日志初始化：``awb.*`` 只有 ``getLogger`` 没有 handler，
所以 30 多处 ``log.info`` 一条都没输出过。这个模块把根补齐，并定死轮转/保留规则。

## 一条规则管全部：按天切、按天留

文件按 **UTC 日期**命名（与行内时间戳同一基准，``grep 2026-09-14`` 拿到的就是那天的行）::

    <data_dir>/logs/<role>-YYYY-MM-DD.log          # 进程日志（control-plane / execution-node）
    <data_dir>/logs/<role>-YYYY-MM-DD.log.1        # 单日超上限时的续卷

daemon 日志（cc-mgr / codex / ssh-helper）由子进程自己 ``open(..., "a")`` 持有 fd，
服务端不能改名它，所以对它们用 logrotate 的 **copytruncate**：跨天时把当前文件复制成
``<stem>-<日期>.log`` 再清空原文件（append 模式下重新写入落到末尾，安全）。见
:func:`rotate_daemon_logs`。

保留默认 **30 天**（:data:`RETENTION_DAYS`），与客户端本机日志、客户端上报同量级：
全仓就一条心法——「日志按天，找那天的日期」。

## 行格式（``operator_diagnostics`` 按它反解，改动要同步 ``parse_log_line``）::

    2026-09-14T12:34:56.789Z INFO  awb.rpc op=alice sess=s_9f2 message

- 时间戳固定 UTC + ``Z``：节点、控制面、客户端可能不在同一时区，对时间线必须同基准。
- ``op=`` / ``sess=`` 只在上下文里有时出现，由 :mod:`awb_common.log_context` 决定。
- 人类可读是为了 ``docker logs`` 直接看；固定前缀是为了 ``grep 'op=alice'`` 和诊断页能
  程序化过滤，不必上 JSON。

同时写 stdout 和文件：stdout 供 ``docker logs`` 用（容器重建即丢，只是方便镜），
**文件才是事实源**（挂 ``/data`` volume，跨重建留存）。
"""

from __future__ import annotations

import logging
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Iterator

from awb_common import log_context

#: 保留天数。客户端本机日志与客户端上报也是 30 天，这里对齐。
RETENTION_DAYS = 30

#: 单日单文件大小上限。超过就滚到 ``.1`` / ``.2`` —— 防日志风暴撑爆 /data volume。
MAX_BYTES_PER_DAY = 32 * 1024 * 1024

#: 单日最多续卷数。写满这么多就不再切，继续追加到最后一份（一天的总量因此有上界）。
MAX_DAILY_BACKUPS = 3

#: 不记入访问日志的路径：健康检查与心跳是平台自己每几秒一次的轮询，属于噪声。
NOISE_PATHS = frozenset({"/health", "/ready", "/node/heartbeat"})

#: 解析一行日志用的正则，与 AwbFormatter 的格式一一对应。
_LOG_LINE_RE = re.compile(
    r"^(?P<ts>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) "
    r"(?P<level>[A-Z]+) +"
    r"(?P<logger>\S+) "
    r"(?:op=(?P<operator>\S+) )?"
    r"(?:sess=(?P<session>\S+) )?"
    r"(?P<msg>.*)$"
)

#: ``<role>-YYYY-MM-DD.log`` 或 ``<role>-YYYY-MM-DD.log.<n>``。
_DAILY_NAME_RE = re.compile(r"^(?P<stem>.+?)-(?P<date>\d{4}-\d{2}-\d{2})\.log(?:\.(?P<seq>\d+))?$")

#: daemon 归档 ``<stem>-YYYY-MM-DD.log``。
_DAILY_ARCHIVE_RE = re.compile(r"^.+-(?P<date>\d{4}-\d{2}-\d{2})\.log$")

#: 凭证类参数的脱敏规则。日志既落盘又进管理端页面，而请求里带的凭证会跟着 URL
#: 进日志（典型是 WS 的 ``?token=<JWT>``：节点票是有效凭证）。
_SECRET_PATTERNS = (
    re.compile(r"(?i)(token|access_token|api_?key|secret|password)=([^&\s\"']+)"),
    re.compile(r"Bearer\s+[A-Za-z0-9._\-]+"),
)

_FORMAT = "%(asctime)s %(levelname)s %(name)s %(context_prefix)s%(message)s"


def redact_secrets(text: str) -> str:
    def _mask(match: re.Match[str]) -> str:
        if match.re.pattern.startswith("Bearer"):
            return "Bearer <redacted>"
        return f"{match.group(1)}=<redacted>"

    out = text
    for pattern in _SECRET_PATTERNS:
        out = pattern.sub(_mask, out)
    return out


class AwbFormatter(logging.Formatter):
    """UTC 毫秒时间戳 + 固定前缀 + operator/session 关联键。"""

    default_time_format = "%Y-%m-%dT%H:%M:%S"

    def formatTime(self, record: logging.LogRecord, datefmt: str | None = None) -> str:  # noqa: N802
        stamp = time.gmtime(record.created)
        base = time.strftime(self.default_time_format, stamp)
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
    """把 contextvar 里的 operator/session 挂到 record 上，并脱敏消息里的凭证。

    脱敏放在 filter 而不是 formatter：所有 handler 共用同一条 record，只要改一次
    ``record.msg`` / ``args``（而不是格式化后的字符串），stdout 与文件两条路都干净。
    """

    def filter(self, record: logging.LogRecord) -> bool:
        if not getattr(record, "operator", None):
            record.operator = log_context.current_operator()
        if not getattr(record, "session", None):
            record.session = log_context.current_session()
        # 先按最终文本脱敏：格式串里的 %s 由 args 填，分开脱会漏掉拼进来的凭证。
        try:
            rendered = record.getMessage()
        except Exception:  # noqa: BLE001 — 参数对不上时不要因为脱敏把日志搞没
            return True
        redacted = redact_secrets(rendered)
        if redacted != rendered:
            record.msg = redacted
            record.args = ()
        return True


class NoiseFilter(logging.Filter):
    """丢掉健康检查 / 心跳这类平台自身的轮询访问日志。

    uvicorn 的访问 logger（``uvicorn.access``）把请求行放在 ``record.args`` 的第三位
    （``client_addr, method, full_path, http_version, status_code``）。这些轮询每几秒一次、
    内容恒定，留着只会把真正要看的东西淹掉。
    """

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and len(args) >= 3:
            path = str(args[2]).split("?", 1)[0]
            if path in NOISE_PATHS:
                return False
        return True


def _date_key(stamp: float | None = None) -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(stamp if stamp is not None else time.time()))


def log_dir(source: Any) -> Path:
    data_dir = Path(source) if isinstance(source, (str, Path)) else Path(source.data_dir)
    return data_dir / "logs"


def log_file_path(source: Any, role: str, *, date: str | None = None) -> Path:
    """某天的进程日志路径；``date`` 缺省为**今天**（UTC）。

    只给测试与工具用——运行时写哪一份由 :class:`DailyFileHandler` 自己按天决定。
    """
    return log_dir(source) / f"{role}-{date or _date_key()}.log"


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


def parse_daily_name(name: str) -> str | None:
    """从 ``<role>-YYYY-MM-DD.log[.n]`` 取出日期；不是这个形状返回 None。"""
    match = _DAILY_NAME_RE.match(name)
    return match.group("date") if match else None


class DailyFileHandler(logging.Handler):
    """按天写 ``<role>-YYYY-MM-DD.log``；单日超上限滚 ``.N``；跨天与滚动时清过期文件。

    自己管文件而不是用 ``TimedRotatingFileHandler``：后者按**写入时刻**切，且保留是
    「份数」不是「天数」，与我们要的「按天、按天留 30 天」不是一回事。
    """

    def __init__(
        self,
        directory: Path,
        role: str,
        *,
        retention_days: int = RETENTION_DAYS,
        max_bytes_per_day: int = MAX_BYTES_PER_DAY,
        max_daily_backups: int = MAX_DAILY_BACKUPS,
        now: Any = None,
    ) -> None:
        super().__init__()
        self.directory = Path(directory)
        self.role = role
        self.retention_days = retention_days
        self.max_bytes_per_day = max_bytes_per_day
        self.max_daily_backups = max_daily_backups
        self._now = now or time.time  # 注入时钟以便测试跨天
        self._stream = None
        self._date: str | None = None
        self._seq = 0

    # ---- 生命周期

    def _path_for(self, date: str, seq: int) -> Path:
        suffix = "" if seq == 0 else f".{seq}"
        return self.directory / f"{self.role}-{date}.log{suffix}"

    def _open(self, date: str, seq: int) -> None:
        self._close()
        self.directory.mkdir(parents=True, exist_ok=True)
        path = self._path_for(date, seq)
        self._stream = open(path, "a", encoding="utf-8")
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        self._date, self._seq = date, seq

    def _close(self) -> None:
        if self._stream is not None:
            try:
                self._stream.close()
            except Exception:  # noqa: BLE001
                pass
        self._stream = None

    def close(self) -> None:  # type: ignore[override]
        self._close()
        super().close()

    def _ensure(self, stamp: float) -> None:
        date = _date_key(stamp)
        if self._date != date:
            self._open(date, 0)
            prune_daily_logs(self.directory, self.role, retention_days=self.retention_days, now=stamp)
            return
        # 同一天：超过单份上限就滚下一卷（写满最后一卷就继续追加，一天总量有上界）。
        if self._seq < self.max_daily_backups:
            try:
                size = self._stream.tell() if self._stream is not None else 0
            except (OSError, ValueError):
                size = 0
            if size >= self.max_bytes_per_day:
                self._open(date, self._seq + 1)

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self._ensure(record.created)
            if self._stream is None:
                return
            self._stream.write(self.format(record) + "\n")
            self._stream.flush()
        except Exception:  # noqa: BLE001 — 日志写失败不该拖垮进程
            self.handleError(record)


def migrate_legacy_log_file(directory: Path, role: str) -> Path | None:
    """把旧的**无日期** ``<role>.log`` 并进按天命名，一次性。

    按大小轮转时代的遗留文件叫 ``<role>.log``，不匹配 ``<role>-<日期>.log``，保留清理
    扫不到它、``ls`` 里又一直挂着，容易和当天文件混淆。这里按它的 mtime 归到对应日期
    （同名就追加合并），迁移后目录里只剩按天文件。
    """
    source = Path(directory) / f"{role}.log"
    if not source.is_file():
        return None
    try:
        content_date = _date_key(source.stat().st_mtime)
    except OSError:
        return None
    target = Path(directory) / f"{role}-{content_date}.log"
    try:
        if target.exists():
            with open(target, "ab") as dst, open(source, "rb") as src:
                dst.write(src.read())
            source.unlink()
        else:
            source.rename(target)
        return target
    except OSError:
        return None


def prune_daily_logs(directory: Path, role: str, *, retention_days: int = RETENTION_DAYS, now: Any = None) -> int:
    """删掉 ``<role>-<日期>.log[.n]`` 里日期早于保留窗口的份。返回删除数。"""
    stamp = now if now is not None else time.time()
    if callable(stamp):
        stamp = stamp()
    cutoff = _date_key(float(stamp) - retention_days * 86400)
    removed = 0
    try:
        entries = list(Path(directory).iterdir())
    except OSError:
        return 0
    for entry in entries:
        if not entry.is_file():
            continue
        date = parse_daily_name(entry.name)
        if date is None or not entry.name.startswith(f"{role}-"):
            continue
        if date >= cutoff:
            continue
        try:
            entry.unlink()
            removed += 1
        except OSError:
            continue
    return removed


def _remove_awb_handlers(root: logging.Logger) -> None:
    """卸掉本模块装的 handler 并 close。

    close 是必须的：文件 handler 不关会占着 fd，Windows 上文件删不掉、Linux 上
    reconfigure 时旧 fd 泄漏。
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
    retention = int(getattr(settings, "log_retention_days", RETENTION_DAYS) or RETENTION_DAYS)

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
        # 旧的无日期文件并进按天命名，免得一直挂在目录里与当天文件混淆。
        migrate_legacy_log_file(directory, role)
        file_handler = DailyFileHandler(directory, role, retention_days=retention)
        file_handler.setFormatter(formatter)
        file_handler.addFilter(context_filter)
        file_handler._awb_handler = True  # type: ignore[attr-defined]
        root.addHandler(file_handler)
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
    # 健康检查 / 心跳的访问日志不进日志：噪声，且恒定。
    logging.getLogger("uvicorn.access").addFilter(NoiseFilter())

    _ = force  # 保留参数以显式表达「强制重配」，当前实现本就无条件重配


# ────────────────────────────── daemon 日志轮转 ──────────────────────────────

def rotate_daemon_log(
    path: Path,
    *,
    label: str | None = None,
    retention_days: int = RETENTION_DAYS,
    now: Any = None,
) -> Path | None:
    """把「昨天及更早」的 daemon 当前日志归档成 ``<label>-<日期>.log`` 并清空原文件。

    当前文件名是 ``<operator_id>.log``（daemon 自己按这个路径写），归档名用**子系统名**
    （``ccmgr`` / ``codex`` / ``helper``）——operator 目录本身已经说明是谁的，文件名再写
    一遍 id 只会让 ``ls`` 变难认。不传 ``label`` 时退回用原文件名的主干。

    daemon 用自己的 fd ``open(..., "a")`` 持续写，服务端不能改名它（改了它还在写旧
    inode），所以用 copytruncate。append 模式下清空后新写入自动落到文件末尾，不需要
    daemon 配合。复制与清空之间理论上有极小窗口丢行 —— 与 logrotate 同一代价。

    当天（UTC）仍在写的文件不动，返回 None；归档了则返回归档路径。同日已有归档
    （daemon 跨天重启过）时不再覆盖，只清空当前文件续写。
    """
    path = Path(path)
    try:
        stat = path.stat()
    except OSError:
        return None
    if stat.st_size == 0:
        return None
    stamp = now if now is not None else time.time()
    if callable(stamp):
        stamp = stamp()
    content_date = _date_key(stat.st_mtime)
    if content_date >= _date_key(float(stamp)):
        return None  # 还是今天写的，留着
    stem = label or path.stem
    archive = path.with_name(f"{stem}-{content_date}{path.suffix}")
    if not archive.exists():
        try:
            archive.write_bytes(path.read_bytes())
        except OSError:
            return None
        # 归档必须跟原文件同属主：服务端以 root 写，不 chown 的话 operator 读不了
        # 自己的日志（隔离要求 operator 对 state 下的文件可读写）。权限沿用 0600。
        # os.chown 是 POSIX-only（开发机 Windows 上没有），所以用 getattr 兜住。
        chown = getattr(os, "chown", None)
        if chown is not None:
            try:
                chown(archive, stat.st_uid, stat.st_gid)
            except OSError:
                pass
        try:
            os.chmod(archive, 0o600)
        except OSError:
            pass
    try:
        with open(path, "r+b") as fh:
            fh.truncate(0)
    except OSError:
        return None
    return archive


def prune_daemon_logs(directory: Path, *, retention_days: int = RETENTION_DAYS, now: Any = None) -> int:
    """删掉 daemon 归档里日期早于保留窗口的 ``<stem>-<日期>.log``。

    ``<stem>-<日期>.log`` 与进程日志的 ``<role>-<日期>.log`` 同形，但这里只处理
    传入目录下的文件——调用方按 ``state/<子系统>/`` 逐个传。
    """
    directory = Path(directory)
    if not directory.is_dir():
        return 0
    stamp = now if now is not None else time.time()
    if callable(stamp):
        stamp = stamp()
    cutoff = _date_key(float(stamp) - retention_days * 86400)
    removed = 0
    for entry in directory.glob("*.log"):
        if not entry.is_file():
            continue
        match = _DAILY_ARCHIVE_RE.match(entry.name)
        if not match or match.group("date") >= cutoff:
            continue
        try:
            entry.unlink()
            removed += 1
        except OSError:
            continue
    return removed
