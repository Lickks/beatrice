"""operator_diagnostics：把一个账号散在四处的日志收成一次读取。

锁住的判据：
- 进程日志按 ``op=<用户名>`` 过滤，别人的行不进来；
- Traceback 续行挂到上一条记录（不然堆栈丢了，排障最需要的恰恰是那一串）；
- 时间窗（since_ms）真的在过滤；
- daemon 日志按 personal_root 下的 ``state/<子系统>/`` 找到，不依赖 DB id。
"""

from __future__ import annotations

import tempfile
import time
import unittest
from pathlib import Path

from awb_common.admin import operator_diagnostics as diag


def _line(ts: str, level: str, operator: str, msg: str, session: str = "") -> str:
    ctx = f"op={operator} " + (f"sess={session} " if session else "")
    return f"{ts} {level} awb.rpc {ctx}{msg}"


class ReadNodeLogTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data = Path(self._tmp.name)
        (self.data / "logs").mkdir(parents=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write(self, name: str, text: str) -> None:
        (self.data / "logs" / name).write_text(text, encoding="utf-8")

    def test_filters_by_operator(self) -> None:
        self._write(
            "execution-node.log",
            "\n".join(
                [
                    _line("2026-09-14T10:00:00.000Z", "INFO", "alice", "a1", "s1"),
                    _line("2026-09-14T10:00:01.000Z", "INFO", "bob", "b1"),
                    _line("2026-09-14T10:00:02.000Z", "ERROR", "alice", "a2", "s1"),
                ]
            )
            + "\n",
        )
        result = diag.read_node_log(self.data, "alice", since_ms=0)
        self.assertEqual(result["matched"], 2)
        self.assertEqual([row["msg"] for row in result["lines"]], ["a1", "a2"])
        self.assertEqual(result["lines"][0]["session"], "s1")

    def test_traceback_continuation_attached(self) -> None:
        self._write(
            "execution-node.log",
            _line("2026-09-14T10:00:00.000Z", "ERROR", "alice", "boom")
            + "\n  File \"x.py\", line 3, in <module>\n    raise ValueError()\n",
        )
        result = diag.read_node_log(self.data, "alice", since_ms=0)
        self.assertEqual(result["matched"], 1)
        self.assertIn("File \"x.py\"", result["lines"][0]["msg"])
        self.assertIn("raise ValueError()", result["lines"][0]["msg"])

    def test_since_window_filters(self) -> None:
        now = time.time()
        old = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now - 7200))
        fresh = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now - 60))
        self._write(
            "execution-node.log",
            _line(f"{old}.000Z", "INFO", "alice", "old") + "\n"
            + _line(f"{fresh}.000Z", "INFO", "alice", "fresh") + "\n",
        )
        result = diag.read_node_log(self.data, "alice", since_ms=int((now - 3600) * 1000))
        self.assertEqual([row["msg"] for row in result["lines"]], ["fresh"])

    def test_rotated_files_included(self) -> None:
        # 轮转出来的旧档也要读：事故现场常刚好落在那里面。
        self._write("execution-node.log.1", _line("2026-09-14T09:00:00.000Z", "WARNING", "alice", "rotated") + "\n")
        self._write("execution-node.log", _line("2026-09-14T10:00:00.000Z", "INFO", "alice", "current") + "\n")
        result = diag.read_node_log(self.data, "alice", since_ms=0)
        self.assertEqual({row["msg"] for row in result["lines"]}, {"rotated", "current"})


class DaemonLogTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_reads_state_tree_without_db(self) -> None:
        root = self.data / "operators" / "alice" / "state"
        (root / "ccmgr").mkdir(parents=True)
        (root / "codex").mkdir(parents=True)
        (root / "ssh").mkdir(parents=True)
        (root / "ccmgr" / "op-1.log").write_text("[cc-mgr][info] cc ready\n", encoding="utf-8")
        (root / "codex" / "op-1.log").write_text("[codex] codex ready\n", encoding="utf-8")
        (root / "ssh" / "helper.log").write_text("[ssh] helper ready\n", encoding="utf-8")

        rows = diag.read_daemon_logs_by_name(self.data, "alice")
        self.assertEqual({row["name"] for row in rows}, {"cc-mgr", "codex", "ssh-helper"})
        by_name = {row["name"]: row for row in rows}
        self.assertIn("cc ready", by_name["cc-mgr"]["text"])

    def test_missing_daemon_logs_is_empty(self) -> None:
        self.assertEqual(diag.read_daemon_logs_by_name(self.data, "nobody"), [])


if __name__ == "__main__":
    unittest.main()
