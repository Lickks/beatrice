"""B1b-CP：发版上传的写盘与 fsync 必须移出事件循环。

审计问题 B1b（perf-20260920）：``client_release.ClientReleaseService.upload``
在 async 路由里逐 chunk 同步 ``write`` + ``fsync``——传包那几秒 CP 事件循环被卡，
所有在线用户的流式输出、登录、心跳排队。

机械判据：慢写盘时 event-loop ticker 持续推进。把 ``Path.open`` 拦下来的写句柄
包一层「每次 write 睡 50ms」的慢速包装，上传 6 个 chunk 期间用
``asyncio.sleep(0.001)`` 的 ticker 计数：同步实现把循环卡死（ticker ≈ 0），
有界 worker 实现 ticker 至少推进几十次。backpressure 节奏
（``await stream.read(CHUNK_SIZE)``）与落盘语义（sha256、.tmp 命名、
``os.replace`` 原子落位、失败清理）保持不变，一并钉住。
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import time
from pathlib import Path

import pytest

from awb_cp.client_release import ClientReleaseService


CHUNK_BYTES = 64 * 1024
CHUNK_COUNT = 6
WRITE_DELAY_SEC = 0.05
MIN_TICKS = 10


class MemoryStore:
    def __init__(self) -> None:
        self.values: dict[str, object] = {}

    def get_platform_setting(self, key: str):
        return self.values.get(key)

    def set_platform_setting(self, key: str, value: object, *, updated_by: str | None = None):
        self.values[key] = value


class AsyncFile:
    def __init__(self, content: bytes) -> None:
        self.stream = io.BytesIO(content)

    async def read(self, size: int) -> bytes:
        return self.stream.read(size)


class _SlowWriter:
    """把真实句柄包一层：每次 write 睡固定时长，其余委托。"""

    def __init__(self, handle: io.BufferedWriter, delay: float) -> None:
        self._handle = handle
        self._delay = delay

    def write(self, data: bytes) -> int:
        time.sleep(self._delay)
        return self._handle.write(data)

    def flush(self) -> None:
        self._handle.flush()

    def fsync(self, fd: int) -> None:  # pragma: no cover - 仅防误用
        raise AssertionError("fsync 应走 os.fsync(fd)")

    def fileno(self) -> int:
        return self._handle.fileno()

    def __enter__(self) -> "_SlowWriter":
        return self

    def __exit__(self, *_exc) -> None:
        self._handle.close()


@pytest.fixture()
def slow_disk(monkeypatch: pytest.MonkeyPatch):
    """拦截 ``Path.open`` 的独占写句柄并加写延迟；顺带把 CHUNK_SIZE 调小提速。"""
    import awb_cp.client_release as cr

    real_open = Path.open

    def slow_open(self, mode="r", *args, **kwargs):
        handle = real_open(self, mode, *args, **kwargs)
        if "x" in mode and "b" in mode:
            return _SlowWriter(handle, WRITE_DELAY_SEC)
        return handle

    monkeypatch.setattr(Path, "open", slow_open)
    monkeypatch.setattr(cr, "CHUNK_SIZE", CHUNK_BYTES)


def _service(tmp_path: Path) -> ClientReleaseService:
    return ClientReleaseService(MemoryStore(), tmp_path, max_upload_bytes=64 * 1024 * 1024)


def test_upload_write_does_not_block_event_loop(tmp_path: Path, slow_disk) -> None:
    service = _service(tmp_path)
    content = b"x" * (CHUNK_BYTES * CHUNK_COUNT)

    async def run() -> tuple[dict, int]:
        loop = asyncio.get_running_loop()
        ticks = 0

        async def ticker() -> None:
            nonlocal ticks
            while True:
                await asyncio.sleep(0.001)
                ticks += 1

        counter = asyncio.create_task(ticker())
        try:
            asset = await service.upload("1.0.0", "win32-x64", "Beatrice.zip", AsyncFile(content))
        finally:
            counter.cancel()
            try:
                await counter
            except asyncio.CancelledError:
                pass
        return asset, ticks

    asset, ticks = asyncio.run(run())

    # 功能语义不变：内容、摘要、原子落位、无 tmp 残留。
    target = service.resolve_file(asset["file"].removeprefix("files/"))
    assert target.read_bytes() == content
    assert asset["sha256"] == hashlib.sha256(content).hexdigest()
    assert asset["size"] == len(content)
    assert not list((service.root / "files" / "win32-x64" / "1.0.0").glob("*.tmp"))

    # 机械判据：慢写盘期间 ticker 持续推进（同步实现 ≈ 0，直接红）。
    assert ticks >= MIN_TICKS, (
        f"写 {CHUNK_COUNT} 个 chunk 期间 event-loop ticker 只推进了 {ticks} 次"
        f"（阈值 {MIN_TICKS}）——写盘仍阻塞事件循环"
    )


def test_upload_failure_cleanup_and_limit_preserved(tmp_path: Path, slow_disk) -> None:
    """worker 化后 size 上限与失败清理保持原语义。"""
    from awb_cp.client_release import ClientReleaseError

    small = ClientReleaseService(
        MemoryStore(), tmp_path, max_upload_bytes=CHUNK_BYTES + 1
    )
    with pytest.raises(ClientReleaseError) as error:
        asyncio.run(
            small.upload(
                "1.0.0",
                "win32-x64",
                "Beatrice.zip",
                AsyncFile(b"y" * (CHUNK_BYTES * 2)),
            )
        )
    assert error.value.code == "file_too_large"
    assert error.value.status == 413
    assert not list((small.root / "files" / "win32-x64" / "1.0.0").glob("*.tmp"))
