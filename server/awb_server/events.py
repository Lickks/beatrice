from __future__ import annotations

import asyncio
import json
import threading
import time
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any


# High-frequency stream types: keep live subscribers, but do not bloat replay history.
_EPHEMERAL_TYPES = frozenset({"text", "usage"})


@dataclass
class Event:
    type: str
    session_id: str
    turn_id: str | None = None
    data: dict[str, Any] = field(default_factory=dict)
    ts: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return {
            "type": self.type,
            "session_id": self.session_id,
            "turn_id": self.turn_id,
            "data": self.data,
            "ts": self.ts,
        }


class EventBus:
    """In-process pub/sub for turn streams. Thread-safe publish; async subscribe.

    Streaming notes:
    - `text` deltas are ephemeral: fan-out to live subscribers only (no history).
    - Boundary events (turn_started/tool/approval/done/error) are kept for replay.
    - Subscriber queues are larger to absorb token bursts; overflow drops oldest.
    """

    def __init__(self, history: int = 200, queue_size: int = 2048) -> None:
        self._lock = threading.Lock()
        self._subs: dict[str, list[asyncio.Queue]] = defaultdict(list)
        self._history: dict[str, list[Event]] = defaultdict(list)
        self._history_limit = history
        self._queue_size = max(64, queue_size)
        self._loop: asyncio.AbstractEventLoop | None = None

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def publish(self, event: Event) -> None:
        from .secret_filter import collect_secret_values, redact_obj

        secrets = collect_secret_values()
        if secrets and event.data:
            event = Event(
                type=event.type,
                session_id=event.session_id,
                turn_id=event.turn_id,
                data=redact_obj(event.data, secrets),
                ts=event.ts,
            )
        with self._lock:
            if event.type not in _EPHEMERAL_TYPES:
                hist = self._history[event.session_id]
                hist.append(event)
                if len(hist) > self._history_limit:
                    del hist[: len(hist) - self._history_limit]
            queues = list(self._subs.get(event.session_id, []))
        for q in queues:
            self._enqueue(q, event)

    def subscribe(self, session_id: str, *, replay: bool = True) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=self._queue_size)
        with self._lock:
            self._subs[session_id].append(q)
            past = list(self._history.get(session_id, [])) if replay else []
        for ev in past:
            self._enqueue(q, ev)
        return q

    def unsubscribe(self, session_id: str, q: asyncio.Queue) -> None:
        with self._lock:
            subs = self._subs.get(session_id)
            if not subs:
                return
            try:
                subs.remove(q)
            except ValueError:
                pass

    def sse_line(self, event: Event) -> str:
        return f"data: {json.dumps(event.to_dict(), ensure_ascii=False)}\n\n"

    @staticmethod
    def _enqueue(q: asyncio.Queue, event: Event) -> None:
        """Put event; if full, drop oldest then retry once (prefer fresh tokens)."""
        try:
            q.put_nowait(event)
            return
        except asyncio.QueueFull:
            pass
        try:
            q.get_nowait()
        except asyncio.QueueEmpty:
            pass
        try:
            q.put_nowait(event)
        except asyncio.QueueFull:
            pass
