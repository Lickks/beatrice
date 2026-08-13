from __future__ import annotations

import threading
import time
from collections import defaultdict, deque


class RateLimiter:
    """Simple sliding-window limiter (per key). Thread-safe."""

    def __init__(self, *, max_calls: int = 120, window_sec: float = 60.0) -> None:
        self.max_calls = max(1, int(max_calls))
        self.window_sec = float(window_sec)
        self._hits: dict[str, deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            q = self._hits[key]
            cutoff = now - self.window_sec
            while q and q[0] < cutoff:
                q.popleft()
            if len(q) >= self.max_calls:
                return False
            q.append(now)
            return True

    def remaining(self, key: str) -> int:
        now = time.monotonic()
        with self._lock:
            q = self._hits[key]
            cutoff = now - self.window_sec
            while q and q[0] < cutoff:
                q.popleft()
            return max(0, self.max_calls - len(q))
