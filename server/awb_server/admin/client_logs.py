"""客户端日志上报的落盘端。

桌面端把**已脱敏**的日志按上传编号分批送上来，落到
``<data_dir>/client-logs/<YYYY-MM-DD>/<编号>/``：一份 ``meta.json`` 记环境信息，
一份 ``logs.jsonl`` 按到达顺序追加。用户报障时口述编号，管理员在服务器上按编号直接取。

不进 MySQL：这是排障物料——体量大、只按编号取一次、过期即删。塞进数据库只会让备份
和迁移跟着变重，而检索需求就只有「按编号找」这一种，目录名已经满足。

信任边界：脱敏在**客户端**做（`main/log-upload/redact.ts` 的白名单），服务端不再解析
正文，只做体量与形状校验后原样落盘。所以这里的校验目标不是「内容安全」，而是
「一个跑飞的客户端不能把服务器磁盘写满、不能用编号跳出目录」。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any


# 与客户端 `shared/logUpload.ts` 的 UPLOAD_CODE_ALPHABET 逐字对应（去掉了 0/1/I/L/O/U）。
# 服务端独立校验一遍：编号直接进路径，客户端说什么就信什么等于把目录结构交给对端。
_UPLOAD_CODE_RE = re.compile(r"^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$")

#: 单次 RPC 的正文上限。客户端按 1MB 切批（`log-upload/limits.ts` 的 MAX_BATCH_BYTES），
#: 这里给 4MB 余量即可，超出说明对端不是我们的客户端。
MAX_BATCH_BYTES = 4 * 1024 * 1024

#: 单次 RPC 的条数上限。客户端一批最多 500 条。
MAX_LOGS_PER_BATCH = 2000

#: 单个上传编号累计可写入的字节。客户端一次上报最多采 24MB 原始日志，脱敏后更小；
#: 64MB 意味着同一个编号被重放多次也翻不出天。
MAX_BYTES_PER_UPLOAD = 64 * 1024 * 1024

#: 保留天数。到期整天删除，与客户端本机日志保留期同量级。
RETENTION_DAYS = 30

#: 单个字段值的长度上限（meta 里的环境串）。
MAX_META_VALUE_CHARS = 256

_LOG_FIELDS = ("ts", "level", "src", "scope", "msg")

_META_FIELDS = (
    "uploadCode",
    "userId",
    "deviceId",
    "appVersion",
    "region",
    "platform",
    "arch",
    "osVersion",
    "uiLanguage",
    "reason",
    "crashToken",
    "crashAtMs",
)


class ClientLogError(Exception):
    """形状 / 体量校验失败。调用方转成 RpcError。"""

    def __init__(self, message: str, code: str = "client_log_invalid") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


@dataclass
class StoredBatch:
    upload_code: str
    day: str
    records: int
    bytes_written: int
    path: str


def _root(data_dir: Path) -> Path:
    return Path(data_dir) / "client-logs"


def _require_upload_code(raw: Any) -> str:
    code = str(raw or "").strip().upper()
    if not _UPLOAD_CODE_RE.match(code):
        raise ClientLogError("uploadCode must look like XXXX-XXXX")
    return code


def _clean_meta(raw: Any) -> dict[str, Any]:
    """按白名单投影 meta。未知字段直接丢——客户端将来多送什么都不落盘。"""
    if not isinstance(raw, dict):
        raise ClientLogError("meta must be an object")
    out: dict[str, Any] = {}
    for key in _META_FIELDS:
        if key not in raw or raw[key] is None:
            continue
        value = raw[key]
        if key == "crashAtMs":
            try:
                out[key] = int(value)
            except (TypeError, ValueError):
                continue
            continue
        text = str(value)
        if text:
            out[key] = text[:MAX_META_VALUE_CHARS]
    return out


def _clean_logs(raw: Any) -> list[dict[str, str]]:
    """按白名单投影每条记录。字段集与客户端 `UploadRecord` 一致。"""
    if not isinstance(raw, list):
        raise ClientLogError("logs must be an array")
    if len(raw) > MAX_LOGS_PER_BATCH:
        raise ClientLogError(f"too many logs in one batch (max {MAX_LOGS_PER_BATCH})", "client_log_too_large")
    out: list[dict[str, str]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        record = {field: str(item.get(field) or "") for field in _LOG_FIELDS}
        if record["msg"] or record["scope"]:
            out.append(record)
    return out


def _dir_size(path: Path) -> int:
    total = 0
    for entry in path.glob("*"):
        try:
            total += entry.stat().st_size
        except OSError:
            continue
    return total


def prune(data_dir: Path, *, now: float | None = None, retention_days: int = RETENTION_DAYS) -> int:
    """删掉超过保留期的整天目录。返回删除的天数。

    按目录名（``YYYY-MM-DD``）判断而不是 mtime：追加写会不断刷新 mtime，
    按 mtime 判会让一个持续被写的旧日期永远留着。
    """
    root = _root(data_dir)
    if not root.is_dir():
        return 0
    cutoff = time.strftime("%Y-%m-%d", time.gmtime((now or time.time()) - retention_days * 86400))
    removed = 0
    for child in root.iterdir():
        if not child.is_dir() or not re.match(r"^\d{4}-\d{2}-\d{2}$", child.name):
            continue
        if child.name >= cutoff:
            continue
        shutil.rmtree(child, ignore_errors=True)
        removed += 1
    return removed


def store_batch(
    data_dir: Path,
    operator: str,
    params: dict[str, Any],
    *,
    now: float | None = None,
) -> StoredBatch:
    """落盘一批客户端日志。同一个上传编号的多批会追加进同一份 ``logs.jsonl``。"""
    meta = _clean_meta(params.get("meta"))
    upload_code = _require_upload_code(meta.get("uploadCode") or params.get("uploadCode"))
    logs = _clean_logs(params.get("logs"))
    if not logs:
        raise ClientLogError("logs is empty", "client_log_empty")

    body = "".join(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n" for record in logs)
    encoded = body.encode("utf-8")
    if len(encoded) > MAX_BATCH_BYTES:
        raise ClientLogError(f"batch exceeds {MAX_BATCH_BYTES} bytes", "client_log_too_large")

    stamp = now or time.time()
    day = time.strftime("%Y-%m-%d", time.gmtime(stamp))
    target = _root(data_dir) / day / upload_code
    is_new = not target.exists()
    # 0o700：这是排障物料，只有跑 Server 的身份该读得到。operator 进程不需要访问。
    target.mkdir(parents=True, exist_ok=True, mode=0o700)
    if is_new:
        # 新编号才做一次清理：追加批次时再扫一遍目录纯属浪费。
        try:
            prune(data_dir, now=stamp)
        except OSError:
            pass

    if _dir_size(target) + len(encoded) > MAX_BYTES_PER_UPLOAD:
        raise ClientLogError(f"upload {upload_code} exceeds {MAX_BYTES_PER_UPLOAD} bytes", "client_log_too_large")

    meta_path = target / "meta.json"
    if not meta_path.exists():
        record = {
            **meta,
            "uploadCode": upload_code,
            "operator": operator,
            "receivedAt": int(stamp * 1000),
        }
        _write_private(meta_path, json.dumps(record, ensure_ascii=False, indent=2) + "\n")

    logs_path = target / "logs.jsonl"
    existed = logs_path.exists()
    with open(logs_path, "a", encoding="utf-8") as fh:
        fh.write(body)
    if not existed:
        os.chmod(logs_path, 0o600)

    return StoredBatch(
        upload_code=upload_code,
        day=day,
        records=len(logs),
        bytes_written=len(encoded),
        path=str(target),
    )


#: 一次 list 最多扫多少个上传目录。管理端按时间倒序看最近的，扫全量没有意义。
MAX_LIST_SCAN = 2000

#: read 返回给管理端的正文上限。超出截断并在返回里标注 —— 管理端是浏览器，
#: 一次塞几十 MB 只会把页面卡死；真要全量就上服务器取文件。
MAX_READ_BYTES = 4 * 1024 * 1024


def list_uploads(
    data_dir: Path,
    *,
    limit: int = 200,
    operator: str | None = None,
    code: str | None = None,
) -> list[dict[str, Any]]:
    """按接收时间倒序列出上传记录（只读 meta.json，不碰正文）。

    `code` 支持大小写与缺失连字符的输入：用户是**口述**编号给管理员的，
    要求管理员一字不差地敲回来没有道理。
    """
    root = _root(data_dir)
    if not root.is_dir():
        return []
    wanted_operator = (operator or "").strip().lower() or None
    wanted_code = _normalize_code_query(code)

    rows: list[dict[str, Any]] = []
    scanned = 0
    # 目录名是 YYYY-MM-DD,倒序遍历即时间倒序,不用先全量读再排。
    for day_dir in sorted((d for d in root.iterdir() if d.is_dir()), reverse=True):
        for upload_dir in sorted(day_dir.iterdir(), reverse=True):
            if scanned >= MAX_LIST_SCAN or len(rows) >= limit:
                return rows
            if not upload_dir.is_dir():
                continue
            scanned += 1
            if wanted_code and wanted_code not in upload_dir.name.replace("-", ""):
                continue
            row = _read_meta(day_dir.name, upload_dir)
            if row is None:
                continue
            if wanted_operator and wanted_operator not in str(row.get("operator", "")).lower():
                continue
            rows.append(row)
    return rows


def _normalize_code_query(code: str | None) -> str | None:
    raw = (code or "").strip().upper().replace("-", "")
    return raw or None


def _read_meta(day: str, upload_dir: Path) -> dict[str, Any] | None:
    logs_path = upload_dir / "logs.jsonl"
    try:
        size = logs_path.stat().st_size
    except OSError:
        # 没有正文的目录不是一条可用记录(半截写入 / 被手工删过)。
        return None
    meta: dict[str, Any] = {}
    try:
        meta = json.loads((upload_dir / "meta.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        # meta 坏了不该让整条记录消失 —— 正文才是排障要的东西。
        meta = {}
    if not isinstance(meta, dict):
        meta = {}
    return {
        **{k: v for k, v in meta.items() if k in (*_META_FIELDS, "operator", "receivedAt")},
        "uploadCode": meta.get("uploadCode") or upload_dir.name,
        "day": day,
        "bytes": size,
    }


def read_upload(data_dir: Path, day: str, code: str) -> dict[str, Any]:
    """读回一次上传的正文。`day` / `code` 都独立校验，不信调用方拼路径。"""
    upload_code = _require_upload_code(code)
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", str(day or "")):
        raise ClientLogError("day must look like YYYY-MM-DD")
    target = _root(data_dir) / day / upload_code
    logs_path = target / "logs.jsonl"
    if not logs_path.is_file():
        raise ClientLogError(f"upload {upload_code} not found", "client_log_not_found")

    size = logs_path.stat().st_size
    with open(logs_path, "rb") as fh:
        raw = fh.read(MAX_READ_BYTES)
    truncated = size > len(raw)
    if truncated:
        # 从末尾截断可能切断最后一行,丢掉残行免得管理端解析出半条记录。
        raw = raw.rsplit(b"\n", 1)[0]
    meta = _read_meta(day, target) or {}
    return {
        "uploadCode": upload_code,
        "day": day,
        "meta": meta,
        "text": raw.decode("utf-8", errors="replace"),
        "bytes": size,
        "truncated": truncated,
    }


def _write_private(path: Path, text: str) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.chmod(path, 0o600)
