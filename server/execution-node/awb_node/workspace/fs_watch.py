from __future__ import annotations

import asyncio
import threading
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from watchfiles import Change, DefaultFilter, watch


_WATCH_CLOSE_ERROR = 4410
_WATCH_CLOSE_LIMIT = 4429
_MAX_EVENTS_PER_FRAME = 512


class FsWatchError(RuntimeError):
    def __init__(self, message: str, code: str, close_code: int = _WATCH_CLOSE_ERROR) -> None:
        super().__init__(message)
        self.code = code
        self.close_code = close_code


class WorkspaceWatchFilter(DefaultFilter):
    def __init__(self, *, hide_meta_files: bool = True) -> None:
        self.ignored_dir_names = {
            ".git",
            ".svn",
            ".hg",
            "node_modules",
            "__pycache__",
            "vendor",
            ".venv",
            ".cache",
            ".vs",
            ".idea",
            ".vscode-test",
            "dist",
            "build",
            "out",
            ".next",
            "target",
            "bin",
            "obj",
            "Library",
            "Temp",
            "Logs",
            "UserSettings",
            "AssetDepotOutput",
            "ChuangXiangEditorCache",
        }
        super().__init__(ignore_dirs=tuple(self.ignored_dir_names))
        self.hide_meta_files = hide_meta_files

    def __call__(self, change: Change, path: str) -> bool:
        if any(part in self.ignored_dir_names for part in Path(path).parts):
            return False
        if not super().__call__(change, path):
            return False
        name = Path(path).name
        if name in {".DS_Store", "Thumbs.db"} or name.endswith(".xdt-tmp"):
            return False
        if self.hide_meta_files and name.endswith(".meta"):
            return False
        return True


def _event_type(change: Change) -> str | None:
    if change is Change.added:
        return "add"
    if change is Change.modified:
        return "change"
    if change is Change.deleted:
        return "unlink"
    return None


def _relative_event(root: Path, change: Change, raw_path: str) -> dict[str, str] | None:
    try:
        root_path = root.resolve()
        path = Path(raw_path)
        if not path.is_absolute():
            path = (root_path / path).resolve()
        else:
            path = path.resolve()
        rel = path.relative_to(root_path).as_posix()
    except (ValueError, OSError):
        return None
    if not rel or rel == "." or rel.startswith("../"):
        return None
    event_type = _event_type(change)
    if event_type is None:
        return None
    return {"type": event_type, "relPath": rel}


WatchFactory = Callable[..., AsyncIterator[set[tuple[Change, str]]]]


async def threaded_awatch(
    *paths: Path | str,
    stop_event: asyncio.Event | None = None,
    **kwargs: Any,
) -> AsyncIterator[set[tuple[Change, str]]]:
    """``watchfiles.awatch`` 的替身：阻塞的 ``watch`` 跑在这条监听自己的线程里。

    ``awatch`` 用 ``anyio.to_thread`` 跑，每条连接长期占 anyio 池（默认 40，
    同步路由和每个请求的鉴权都要从这里拿名额）的一个名额，监听一多整个节点
    都变慢。``stop_event`` 只被 Rust 侧读 ``is_set()``，跨线程读是安全的。
    """
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[Any] = asyncio.Queue()
    stop = stop_event if stop_event is not None else asyncio.Event()
    done = object()

    def post(item: Any) -> None:
        try:
            loop.call_soon_threadsafe(queue.put_nowait, item)
        except RuntimeError:  # 事件循环已关（节点退出）
            pass

    def run() -> None:
        try:
            for changes in watch(*paths, stop_event=stop, raise_interrupt=False, **kwargs):
                post(changes)
        except BaseException as error:  # noqa: BLE001 — 交给协程侧抛
            post(error)
        else:
            post(done)

    threading.Thread(target=run, name="fs-watch", daemon=True).start()
    try:
        while (item := await queue.get()) is not done:
            if isinstance(item, BaseException):
                raise item
            yield item
    finally:
        stop.set()


class WorkspaceWatchHost:
    def __init__(
        self,
        *,
        max_per_operator: int = 16,
        watch_factory: WatchFactory = threaded_awatch,
    ) -> None:
        self.max_per_operator = max(1, max_per_operator)
        self._watch_factory = watch_factory
        self._active: dict[str, set[asyncio.Event]] = {}
        self._sockets: dict[asyncio.Event, WebSocket] = {}
        self._tasks: set[asyncio.Task[None]] = set()
        self._lock = asyncio.Lock()

    async def _reserve(self, operator_id: str) -> asyncio.Event:
        async with self._lock:
            active = self._active.setdefault(operator_id, set())
            if len(active) >= self.max_per_operator:
                raise FsWatchError("too many filesystem watches", "fs_watch_limit", _WATCH_CLOSE_LIMIT)
            stop_event = asyncio.Event()
            active.add(stop_event)
            return stop_event

    async def _release(self, operator_id: str, stop_event: asyncio.Event) -> None:
        async with self._lock:
            active = self._active.get(operator_id)
            if not active:
                return
            active.discard(stop_event)
            if not active:
                self._active.pop(operator_id, None)

    async def bridge_websocket(
        self,
        websocket: WebSocket,
        *,
        operator_id: str,
        root: Path,
        hide_meta_files: bool = True,
    ) -> None:
        try:
            stop_event = await self._reserve(operator_id)
        except FsWatchError as error:
            await websocket.accept()
            await websocket.send_json({"type": "error", "code": error.code, "error": str(error)})
            await websocket.close(code=error.close_code)
            return
        await websocket.accept()
        producer: asyncio.Task[None] | None = None
        consumer: asyncio.Task[None] | None = None
        try:
            async def produce() -> None:
                async for changes in self._watch_factory(
                    root,
                    watch_filter=WorkspaceWatchFilter(hide_meta_files=hide_meta_files),
                    debounce=100,
                    step=50,
                    stop_event=stop_event,
                    rust_timeout=500,
                    recursive=True,
                    ignore_permission_denied=True,
                ):
                    events = [
                        event
                        for change, path in sorted(changes, key=lambda row: row[1])
                        if (event := _relative_event(root, change, path)) is not None
                    ]
                    for start in range(0, len(events), _MAX_EVENTS_PER_FRAME):
                        await websocket.send_json(
                            {"type": "events", "events": events[start : start + _MAX_EVENTS_PER_FRAME]}
                        )

            async def consume() -> None:
                while True:
                    message = await websocket.receive()
                    if message.get("type") == "websocket.disconnect":
                        return

            producer = asyncio.create_task(produce())
            consumer = asyncio.create_task(consume())
            self._tasks.update({producer, consumer})
            self._sockets[stop_event] = websocket
            await asyncio.sleep(0)
            await websocket.send_json({"type": "ready", "protocol": 1})
            done, pending = await asyncio.wait(
                {producer, consumer},
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            for task in done:
                error = task.exception()
                if error is None or isinstance(error, WebSocketDisconnect):
                    continue
                if isinstance(error, asyncio.CancelledError):
                    continue
                if isinstance(error, FsWatchError):
                    raise error
                try:
                    await websocket.send_json(
                        {"type": "error", "code": "fs_watch_failed", "error": str(error)}
                    )
                finally:
                    await websocket.close(code=_WATCH_CLOSE_ERROR)
        except WebSocketDisconnect:
            pass
        except FsWatchError as error:
            try:
                await websocket.send_json({"type": "error", "code": error.code, "error": str(error)})
                await websocket.close(code=error.close_code)
            except Exception:
                pass
        finally:
            stop_event.set()
            for task in (producer, consumer):
                if task is not None:
                    task.cancel()
                    self._tasks.discard(task)
            await asyncio.gather(*(task for task in (producer, consumer) if task is not None), return_exceptions=True)
            self._sockets.pop(stop_event, None)
            await self._release(operator_id, stop_event)

    async def stop_all(self) -> None:
        async with self._lock:
            events = [event for active in self._active.values() for event in active]
            tasks = list(self._tasks)
        for event in events:
            event.set()
            websocket = self._sockets.get(event)
            if websocket is not None:
                try:
                    await websocket.close(code=1001)
                except Exception:
                    pass
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        async with self._lock:
            self._tasks.clear()
            self._active.clear()


__all__ = ["FsWatchError", "WorkspaceWatchFilter", "WorkspaceWatchHost", "_relative_event"]
