"""内存版对象存储：接口与 ``awb_common.objectstore.ObjectStore`` 一致，单测用。"""

from __future__ import annotations

from collections.abc import Iterator
from typing import BinaryIO

from awb_common.objectstore import ObjectInfo, ObjectNotFound


class FakeObjectStore:
    bucket = "fake"

    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, str, dict[str, str]]] = {}

    def put_bytes(self, key: str, data: bytes, content_type: str = "application/octet-stream",
                  metadata: dict[str, str] | None = None) -> None:
        self.objects[key] = (bytes(data), content_type, dict(metadata or {}))

    def put_stream(self, key: str, reader: BinaryIO, content_type: str = "application/octet-stream",
                   metadata: dict[str, str] | None = None) -> None:
        parts = []
        while chunk := reader.read(1024 * 1024):
            parts.append(chunk)
        self.put_bytes(key, b"".join(parts), content_type, metadata)

    def stat(self, key: str) -> ObjectInfo:
        if key not in self.objects:
            raise ObjectNotFound(key)
        data, content_type, metadata = self.objects[key]
        return ObjectInfo(key, len(data), content_type, dict(metadata))

    def exists(self, key: str) -> bool:
        return key in self.objects

    def iter_bytes(self, key: str, offset: int = 0, length: int | None = None) -> Iterator[bytes]:
        if key not in self.objects:
            raise ObjectNotFound(key)
        data = self.objects[key][0]
        end = len(data) if not length else offset + length
        for start in range(offset, min(end, len(data)), 1024 * 1024):
            yield data[start:min(start + 1024 * 1024, end, len(data))]

    def get_bytes(self, key: str) -> bytes:
        return b"".join(self.iter_bytes(key))

    def delete(self, key: str) -> None:
        self.objects.pop(key, None)

    def list_keys(self, prefix: str) -> Iterator[str]:
        yield from sorted(key for key in self.objects if key.startswith(prefix))
