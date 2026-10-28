"""升级前落在本节点磁盘上的客户端日志上报，搬进控制面的对象存储。

客户端日志改存对象存储后，管理端只列对象存储里的上报。这里在节点启动时把
``<data_dir>/client-logs/<日期>/<编号>/`` 逐个推给控制面：已在库里的跳过，失败的下次启动重来，
搬完在目录里留一个标记文件。本地原文件不删，运维核对后自行清理。

只保留一个版本：下个版本连同控制面的 ``/node/client-logs/import`` 一起删。
"""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any

from awb_node.agent import NodeAgentError, post_json
from awb_node.node_credential import resolve_credential

log = logging.getLogger("awb.legacy-client-logs")

MARKER = ".moved-to-object-store"
CHUNK_BYTES = 2 * 1024 * 1024
_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _chunks(path: Path) -> list[str]:
    """按行切成不超过 ``CHUNK_BYTES`` 的文本块（至少一块，空正文也要送 meta）。"""
    out: list[str] = []
    buf: list[str] = []
    size = 0
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            n = len(line.encode("utf-8"))
            if buf and size + n > CHUNK_BYTES:
                out.append("".join(buf))
                buf, size = [], 0
            buf.append(line)
            size += n
    out.append("".join(buf))
    return out


def _move_one(base: str, node_id: str, credential: str, day: str, directory: Path) -> None:
    body = directory / "logs.jsonl"
    if not body.is_file():
        return
    try:
        meta: Any = json.loads((directory / "meta.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        meta = {}
    if not isinstance(meta, dict):
        meta = {}
    chunks = _chunks(body)
    for seq, text in enumerate(chunks):
        response = post_json(
            f"{base}/node/client-logs/import",
            {
                "node_id": node_id,
                "day": day,
                "code": directory.name,
                "meta": meta,
                "text": text,
                "seq": seq,
                "last": seq == len(chunks) - 1,
            },
            credential,
            timeout=60.0,
        )
        if not (response.get("result") or {}).get("needed", True):
            break
    (directory / MARKER).write_text("", encoding="utf-8")


def run(settings: Any) -> dict[str, int]:
    """返回 ``{"moved": 搬了几个, "failed": 失败几个}``。没有控制面地址或没有旧目录就什么都不做。"""
    base = str(getattr(settings, "control_plane_url", "") or "").rstrip("/")
    root = Path(settings.data_dir) / "client-logs"
    result = {"moved": 0, "failed": 0}
    if not base or not root.is_dir():
        return result
    node_id = str(getattr(settings, "node_id", "") or "")
    credential = resolve_credential(settings)
    for day_dir in sorted(d for d in root.iterdir() if d.is_dir() and _DAY_RE.match(d.name)):
        for directory in sorted(d for d in day_dir.iterdir() if d.is_dir()):
            if (directory / MARKER).exists():
                continue
            try:
                _move_one(base, node_id, credential, day_dir.name, directory)
                result["moved"] += 1
            except (NodeAgentError, OSError) as error:
                result["failed"] += 1
                log.warning("client log %s/%s not moved: %s", day_dir.name, directory.name, error)
    if result["moved"] or result["failed"]:
        log.info("legacy client logs: moved=%d failed=%d", result["moved"], result["failed"])
    return result
