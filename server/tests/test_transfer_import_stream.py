"""B1b-Node：transfer_import 的 staging 落盘与导入必须离开事件循环。

审计问题 B1b（perf-20260920）：``awb_node/app.py`` 的 ``transfer_import`` 在 async
路由里同步 ``handle.write(chunk)``，随后同步调 ``ops("user_data_import", ...)``——
导入是解包 + 落整棵 operator 树的重活。传包/迁入那几秒，节点的事件循环被卡，
所有在线用户的流式输出、登录、心跳排队。

机械判据（同 B1b-CP 的测法）：假 write 睡 50ms、假导入睡 150ms 期间，
``asyncio.sleep(0.001)`` 的 ticker 必须持续推进（同步实现 ≈ 0，直接红）；
staged 文件写完必须 flush + fsync 才交给导入（旧实现没有 fsync）；超过
transfer_max_bytes 抛 ``_StagedUploadTooLarge``（路由转 413，报文保持旧文案），
staged 清理、SHA / source_root 对账参数保持原样。
"""

from __future__ import annotations

import asyncio
import os
import sys
import time
from pathlib import Path
from typing import Any

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.app import _StagedUploadTooLarge, _transfer_import_worker  # noqa: E402

CHUNK_BYTES = 64 * 1024
CHUNK_COUNT = 6
WRITE_DELAY_SEC = 0.05
DISPATCH_DELAY_SEC = 0.15
MIN_TICKS = 10


class _FakeRequest:
    """只提供 stream() 的假上传请求。"""

    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = chunks

    async def stream(self):
        for chunk in self._chunks:
            yield chunk


class _SlowWriter:
    """把真实句柄包一层：每次 write 睡固定时长，其余委托。"""

    def __init__(self, handle: Any, delay: float) -> None:
        self._handle = handle
        self._delay = delay

    def write(self, data: bytes) -> int:
        time.sleep(self._delay)
        return self._handle.write(data)

    def flush(self) -> None:
        self._handle.flush()

    def fileno(self) -> int:
        return self._handle.fileno()

    def close(self) -> None:
        self._handle.close()

    def __enter__(self) -> "_SlowWriter":
        return self

    def __exit__(self, *_exc) -> None:
        self._handle.close()


@pytest.fixture()
def slow_disk(monkeypatch: pytest.MonkeyPatch):
    """拦截 ``Path.open`` 的写句柄并加写延迟。"""
    real_open = Path.open

    def slow_open(self, mode="r", *args, **kwargs):
        handle = real_open(self, mode, *args, **kwargs)
        if "w" in mode and "b" in mode:
            return _SlowWriter(handle, WRITE_DELAY_SEC)
        return handle

    monkeypatch.setattr(Path, "open", slow_open)


def _chunks(count: int, fill: bytes = b"x") -> list[bytes]:
    return [fill * CHUNK_BYTES for _ in range(count)]


def test_transfer_import_worker_keeps_event_loop_responsive(tmp_path: Path, slow_disk) -> None:
    """慢写盘 + 重导入期间 ticker 持续推进（同步实现把循环卡死，直接红）。"""
    calls: list[str] = []

    def slow_import(method: str, params: dict[str, Any] | None) -> dict[str, Any]:
        calls.append(method)
        time.sleep(DISPATCH_DELAY_SEC)  # user_data_import：解包 + 落盘的同步重活
        return {"ok": True, "rows": {"workspaces": 1}}

    async def run() -> tuple[dict[str, Any], int]:
        ticks = 0

        async def ticker() -> None:
            nonlocal ticks
            while True:
                await asyncio.sleep(0.001)
                ticks += 1

        counter = asyncio.create_task(ticker())
        try:
            # MUT3: 写盘 + 导入都在事件循环线程上同步跑（旧实现的阻塞形态）。
            # 与生产调用（transfer_import 路由的 asyncio.to_thread）同形；worker
            # 内部要经 run_coroutine_threadsafe 反向向本循环要 chunk，绝不能在
            # 循环线程上直接调（.result() 会死锁自己正在等的事件）。
            result = await asyncio.to_thread(
                _transfer_import_worker,
                _FakeRequest(_chunks(CHUNK_COUNT)),
                tmp_path,
                max_bytes=64 * 1024 * 1024,
                dispatch=slow_import,
                user_id="alice",
                sha256=None,
                source_root=None,
                upload_loop=asyncio.get_running_loop(),
            )
        finally:
            counter.cancel()
            try:
                await counter
            except asyncio.CancelledError:
                pass
        return result, ticks

    result, ticks = asyncio.run(run())

    # 功能语义不变：导入结果原样返回，staged 在 finally 里清理。
    assert result == {"ok": True, "rows": {"workspaces": 1}}
    assert calls == ["user_data_import"]
    assert not list(tmp_path.glob("upload-*.tar.gz"))

    # 机械判据：慢写盘 + 重导入期间 ticker 持续推进（同步实现 ≈ 0，直接红）。
    assert ticks >= MIN_TICKS, (
        f"写 {CHUNK_COUNT} 个 chunk（每个 {WRITE_DELAY_SEC}s）+ 导入"
        f"（{DISPATCH_DELAY_SEC}s）期间 event-loop ticker 只推进了 {ticks} 次"
        f"（阈值 {MIN_TICKS}）——写盘/导入仍阻塞事件循环"
    )


def test_transfer_import_worker_fsyncs_staged_before_import(tmp_path: Path, monkeypatch) -> None:
    """staged 写完必须 flush + fsync 才交给导入；对账参数原样透传。"""
    payload = b"archive-payload-" * 4096  # 64 KiB
    events: list[str] = []
    real_fsync = os.fsync

    def record_fsync(fd: int) -> None:
        events.append("fsync")
        real_fsync(fd)

    monkeypatch.setattr(os, "fsync", record_fsync)

    captured: dict[str, Any] = {}

    def fake_dispatch(method: str, params: dict[str, Any] | None) -> dict[str, Any]:
        events.append("dispatch")
        captured.update(params or {})
        archive = Path(str(captured.get("archive_path")))
        return {
            "ok": True,
            "archive_exists_at_dispatch": archive.is_file(),
            "archive_bytes": archive.stat().st_size,
        }

    async def _run() -> dict[str, Any]:
        return await asyncio.to_thread(
            _transfer_import_worker,
            _FakeRequest([payload[: CHUNK_BYTES // 2], b"", payload[CHUNK_BYTES // 2 :]]),
            tmp_path,
            max_bytes=64 * 1024 * 1024,
            dispatch=fake_dispatch,
            user_id="alice",
            sha256="a" * 64,
            source_root="/data/operators/alice",
            upload_loop=asyncio.get_running_loop(),
        )

    result = asyncio.run(_run())

    # 导入拿到的 staged 是完整且已落设备的。
    assert result["ok"] is True
    assert result["archive_exists_at_dispatch"] is True
    assert result["archive_bytes"] == len(payload)

    # 对账参数原样透传（SHA 对账在 import_archive 里做，这里钉住透传不丢）。
    assert captured["user_id"] == "alice"
    assert captured["sha256"] == "a" * 64
    assert captured["source_root"] == "/data/operators/alice"
    archive_path = Path(str(captured["archive_path"]))
    assert archive_path.parent == tmp_path
    assert archive_path.name.startswith("upload-") and archive_path.name.endswith(".tar.gz")

    # fsync 必须发生在导入之前（旧实现从不 fsync，直接红）。
    fsync_positions = [i for i, e in enumerate(events) if e == "fsync"]
    assert fsync_positions, "staged 文件从未 fsync——崩溃时导入拿到的是坏归档"
    assert events.count("dispatch") == 1
    assert fsync_positions[0] < events.index("dispatch")


def test_transfer_import_worker_over_limit_raises_and_cleans(tmp_path: Path) -> None:
    """超过 max_bytes 抛 _StagedUploadTooLarge：不调导入，staged 清理干净。"""
    max_bytes = CHUNK_BYTES * 2 + 1
    calls: list[str] = []

    def dispatch(method: str, params: dict[str, Any] | None) -> dict[str, Any]:
        calls.append(method)
        return {}

    async def _run() -> None:
        await asyncio.to_thread(
            _transfer_import_worker,
            _FakeRequest(_chunks(3, fill=b"y")),
            tmp_path,
            max_bytes=max_bytes,
            dispatch=dispatch,
            user_id="alice",
            sha256=None,
            source_root=None,
            upload_loop=asyncio.get_running_loop(),
        )

    with pytest.raises(_StagedUploadTooLarge) as excinfo:
        asyncio.run(_run())

    assert excinfo.value.max_bytes == max_bytes
    # 413 报文与旧实现逐字一致（路由把 str(exc) 原样写进 error 字段）。
    assert str(excinfo.value) == f"uploaded archive too large (max {max_bytes} bytes)"
    assert calls == []  # 超限不走导入
    assert not list(tmp_path.glob("upload-*.tar.gz"))  # staged 已清理（路由 finally 语义）
