"""员工正文里的本地图片（``![名](相对路径)``）换成团队附件。

员工写的路径只在它自己的工作区里有效，团队里的人读不到。节点能读这个工作区，所以在上报结果前
把已上传的本地图换成 ``attachment://<blob_id>``。传不上去的本地图用文字注明。
"""

from __future__ import annotations

import os
import re
import stat
from pathlib import Path
from typing import BinaryIO, Callable, Iterator

from awb_common.team_attachments import MAX_ATTACHMENT_BYTES

from awb_common.ownership import open_operator_dir

IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}
LOCAL_IMAGE = re.compile(r"!\[([^\]\n]*)\]\(([^)\s]+)\)")
SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")


def _open_image(trusted_root: Path, path: str) -> tuple[str, BinaryIO, int] | None:
    """按 ``trusted_root`` 下的相对分量逐级 ``O_NOFOLLOW`` 打开：节点以 root 读，路上任何一级（包括工作区目录
    本身）被换成软链都读不到，不会把工作区外的文件当图片传出去。"""
    rel = os.path.relpath(path, trusted_root)
    parts = tuple(rel.split(os.sep))
    if rel.startswith("..") or os.path.isabs(rel) or not parts[-1]:
        return None
    try:
        dir_fd = open_operator_dir(trusted_root, parts[:-1], uid=None, gid=None, create=False)
    except OSError:
        return None
    try:
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except OSError:
        return None
    finally:
        os.close(dir_fd)
    try:
        info = os.fstat(fd)
        if stat.S_ISREG(info.st_mode) and info.st_size <= MAX_ATTACHMENT_BYTES:
            return parts[-1], os.fdopen(fd, "rb"), info.st_size
    except OSError:
        pass
    os.close(fd)
    return None


def _chunks(source: BinaryIO, size: int) -> Iterator[bytes]:
    while size:
        chunk = source.read(min(size, 256 * 1024))
        if not chunk:
            raise OSError("reply image was truncated during upload")
        size -= len(chunk)
        yield chunk


def inline_local_images(text: str, *, root: Path, trusted_root: Path,
                        upload: Callable[[str, Iterator[bytes], int, str], str | None]) -> str:
    """能在工作区 ``root`` 下读到的本地图换成附件引用；``upload(文件名, 字节, 类型)`` 返回 blob id，失败返回 None。
    ``trusted_root`` 是 operator 的 personal root（它自己换不掉），``root`` 必须在它下面。"""
    base = os.path.normpath(str(root))
    trusted = os.path.normpath(str(trusted_root))

    def swap(match: re.Match[str]) -> str:
        alt, src = match.group(1), match.group(2)
        if SCHEME.match(src):  # http(s)、data:、attachment:// 都不是本地路径
            return match.group(0)
        ctype = IMAGE_TYPES.get(os.path.splitext(src)[1].lower())
        if ctype is None:
            return match.group(0)
        path = os.path.normpath(src if os.path.isabs(src) else os.path.join(base, src))
        unavailable = f"（图片未能上传：{alt or os.path.basename(path)}）"
        if not path.startswith(base + os.sep):
            return unavailable
        found = _open_image(Path(trusted), path)
        if found is None:
            return unavailable
        filename, source, size = found
        with source:
            blob_id = upload(filename, _chunks(source, size), size, ctype)
        return f"![{alt}](attachment://{blob_id})" if blob_id else unavailable

    return LOCAL_IMAGE.sub(swap, text)
