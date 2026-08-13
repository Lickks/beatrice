from __future__ import annotations

import subprocess
import threading
import time
from dataclasses import dataclass, field
from typing import Any


@dataclass
class TrackedProcess:
    pid: int
    turn_id: str
    session_id: str
    started_at: float = field(default_factory=time.time)
    proc: subprocess.Popen | None = None


class ProcessRegistry:
    """Track Claude CLI child processes for interrupt + orphan reaping."""

    def __init__(self) -> None:
        self._by_turn: dict[str, TrackedProcess] = {}
        self._lock = threading.Lock()

    def register(self, turn_id: str, session_id: str, proc: subprocess.Popen) -> None:
        if proc.pid is None:
            return
        with self._lock:
            self._by_turn[turn_id] = TrackedProcess(
                pid=proc.pid,
                turn_id=turn_id,
                session_id=session_id,
                proc=proc,
            )

    def unregister(self, turn_id: str) -> None:
        with self._lock:
            self._by_turn.pop(turn_id, None)

    def kill_turn(self, turn_id: str) -> bool:
        with self._lock:
            t = self._by_turn.get(turn_id)
        if not t or not t.proc:
            return False
        try:
            if t.proc.poll() is None:
                t.proc.kill()
                try:
                    t.proc.wait(timeout=3)
                except Exception:
                    pass
            return True
        finally:
            self.unregister(turn_id)

    def reap_orphans(self, *, max_age_sec: float = 3600.0) -> list[dict[str, Any]]:
        """Kill processes still alive past max_age or with dead parent tracking."""
        now = time.time()
        reaped: list[dict[str, Any]] = []
        with self._lock:
            items = list(self._by_turn.items())
        for turn_id, t in items:
            age = now - t.started_at
            alive = t.proc is not None and t.proc.poll() is None
            if not alive:
                self.unregister(turn_id)
                continue
            if age >= max_age_sec:
                try:
                    t.proc.kill()  # type: ignore[union-attr]
                    try:
                        t.proc.wait(timeout=3)  # type: ignore[union-attr]
                    except Exception:
                        pass
                except Exception:
                    pass
                reaped.append(
                    {
                        "turn_id": turn_id,
                        "session_id": t.session_id,
                        "pid": t.pid,
                        "age_sec": int(age),
                    }
                )
                self.unregister(turn_id)
        return reaped

    def list_alive(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        with self._lock:
            items = list(self._by_turn.values())
        now = time.time()
        for t in items:
            alive = t.proc is not None and t.proc.poll() is None
            if not alive:
                continue
            out.append(
                {
                    "turn_id": t.turn_id,
                    "session_id": t.session_id,
                    "pid": t.pid,
                    "age_sec": int(now - t.started_at),
                }
            )
        return out
