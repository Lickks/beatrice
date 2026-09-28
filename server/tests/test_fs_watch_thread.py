"""文件监听跑在自己的线程里：收得到变化、不占 anyio 公共池、关掉后线程退出。"""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path

import anyio.to_thread

from awb_node.workspace.fs_watch import threaded_awatch


def test_threaded_awatch_yields_changes_without_anyio_tokens(tmp_path: Path) -> None:
    async def run() -> None:
        limiter = anyio.to_thread.current_default_thread_limiter()
        gen = threaded_awatch(tmp_path, debounce=50, step=10, rust_timeout=200)
        first = asyncio.ensure_future(gen.__anext__())
        await asyncio.sleep(0.5)  # 等 watcher 起来
        assert limiter.borrowed_tokens == 0
        (tmp_path / "a.txt").write_text("x")
        changes = await asyncio.wait_for(first, 5)
        assert any(path.endswith("a.txt") for _, path in changes)
        await gen.aclose()

    asyncio.run(run())
    for _ in range(50):  # rust_timeout 200ms 内应察觉 stop 退出
        if not any(t.name == "fs-watch" for t in threading.enumerate()):
            break
        threading.Event().wait(0.1)
    assert not any(t.name == "fs-watch" for t in threading.enumerate())


def test_threaded_awatch_raises_watch_errors(tmp_path: Path) -> None:
    async def run() -> None:
        async for _ in threaded_awatch(tmp_path / "missing", rust_timeout=200):
            pass

    try:
        asyncio.run(run())
    except FileNotFoundError:
        return
    raise AssertionError("监听不存在的目录应把错误抛给协程侧")
