"""员工正文里的本地图片（``![名](相对路径)``）换成团队附件。

员工写的路径只在它自己的工作区里有效，团队里的人读不到。节点能读这个工作区，所以在上报结果前
把能读到的图逐张经团队工具 ``attachment_upload`` 传上去，正文里的路径换成 ``attachment://<blob_id>``。
读不到、越界、不是图片或超过大小的，原样留着（前端会显示「图片无法显示」）。
"""

from __future__ import annotations

import base64
import os
import re
from pathlib import Path
from typing import Callable

from awb_node.workspace import fs as fsmod

IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}
# 与控制面 MAX_TOOL_BYTES 同一个上限
MAX_IMAGE_BYTES = 20 * 1024 * 1024
LOCAL_IMAGE = re.compile(r"!\[([^\]\n]*)\]\(([^)\s]+)\)")
SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")


def inline_local_images(text: str, *, root: Path, upload: Callable[[str, bytes, str], str | None]) -> str:
    """能在 ``root`` 下读到的本地图换成附件引用；``upload(文件名, 字节, 类型)`` 返回 blob id，失败返回 None。"""

    def swap(match: re.Match[str]) -> str:
        alt, src = match.group(1), match.group(2)
        if SCHEME.match(src):  # http(s)、data:、attachment:// 都不是本地路径
            return match.group(0)
        ctype = IMAGE_TYPES.get(os.path.splitext(src)[1].lower())
        if ctype is None:
            return match.group(0)
        try:
            rel = os.path.relpath(src, os.path.realpath(root)) if os.path.isabs(src) else src
            target = fsmod.resolve_under(root, rel)  # 跟随符号链接，指到工作区外的直接拒
            if not target.is_file() or target.stat().st_size > MAX_IMAGE_BYTES:
                return match.group(0)
            blob_id = upload(target.name, target.read_bytes(), ctype)
        except (fsmod.FsError, OSError, ValueError):
            return match.group(0)
        return f"![{alt}](attachment://{blob_id})" if blob_id else match.group(0)

    return LOCAL_IMAGE.sub(swap, text)


def encode_upload(name: str, data: bytes, ctype: str) -> dict[str, str]:
    """``attachment_upload`` 的参数。"""
    return {"filename": name, "content_base64": base64.b64encode(data).decode("ascii"), "content_type": ctype}
