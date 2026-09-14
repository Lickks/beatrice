"""logging_setup：把 root logger 配起来，让 awb.* 的 INFO 真的出得来。

在这之前 ``server/`` 没有任何日志初始化，``awb.*`` 的 effective level 是 WARNING，
28 处 ``log.info`` 一条都没输出过。这里的测试锁住三件事：
1. 配过之后 INFO 真的落到 stdout/stderr 与文件；
2. 行格式固定（UTC 毫秒 + 级别 + logger 名 + op/sess 前缀），诊断页按它反解；
3. ``log_context`` 压入的 operator/session 会自动出现在行里，且嵌套不串。
"""

from __future__ import annotations

import io
import logging
import tempfile
import unittest
from pathlib import Path

from awb_common import log_context
from awb_common.log_context import bind
from awb_common.config import Settings
from awb_common.logging_setup import (
    AwbFormatter,
    DailyFileHandler,
    NoiseFilter,
    configure_logging,
    log_dir,
    log_file_path,
    migrate_legacy_log_file,
    normalize_level,
    parse_daily_name,
    parse_log_line,
    prune_daemon_logs,
    prune_daily_logs,
    reset_logging,
    rotate_daemon_log,
)


class ParseLogLineTests(unittest.TestCase):
    def test_parses_operator_and_session(self) -> None:
        row = parse_log_line(
            "2026-09-14T12:34:56.789Z INFO  awb.rpc op=alice sess=s_9f2 hello world"
        )
        assert row is not None
        self.assertEqual(row["ts"], "2026-09-14T12:34:56.789Z")
        self.assertEqual(row["level"], "INFO")
        self.assertEqual(row["logger"], "awb.rpc")
        self.assertEqual(row["operator"], "alice")
        self.assertEqual(row["session"], "s_9f2")
        self.assertEqual(row["msg"], "hello world")

    def test_parses_without_context(self) -> None:
        row = parse_log_line("2026-09-14T12:34:56.789Z WARNING awb.node startup banner")
        assert row is not None
        self.assertEqual(row["operator"], "")
        self.assertEqual(row["session"], "")
        self.assertEqual(row["msg"], "startup banner")

    def test_rejects_continuation_line(self) -> None:
        # Traceback 续行不该被当成一条新记录。
        self.assertIsNone(parse_log_line("  File \"x.py\", line 3, in <module>"))


class FormatterTests(unittest.TestCase):
    def test_utc_millisecond_timestamp(self) -> None:
        formatter = AwbFormatter("%(asctime)s %(levelname)s %(name)s %(context_prefix)s%(message)s")
        record = logging.LogRecord("awb.rpc", logging.INFO, __file__, 1, "hi", None, None)
        line = formatter.format(record)
        self.assertRegex(line, r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z INFO awb\.rpc hi$")


class LogContextTests(unittest.TestCase):
    def test_nested_context_restores(self) -> None:
        self.assertIsNone(log_context.current_operator())
        with bind(operator="alice", session="s1"):
            self.assertEqual(log_context.current_operator(), "alice")
            self.assertEqual(log_context.current_session(), "s1")
            with bind(session="s2"):
                # 只覆盖传入的那一维：operator 保持外层值。
                self.assertEqual(log_context.current_operator(), "alice")
                self.assertEqual(log_context.current_session(), "s2")
            self.assertEqual(log_context.current_session(), "s1")
        self.assertIsNone(log_context.current_operator())
        self.assertIsNone(log_context.current_session())


class ConfigureLoggingTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.settings = Settings(data_dir=Path(self._tmp.name))
        self._previous_level = logging.getLogger().level

    def tearDown(self) -> None:
        # close 文件 handler，否则 Windows 上临时目录删不掉（文件仍被占用）。
        reset_logging()
        logging.getLogger().setLevel(self._previous_level)
        self._tmp.cleanup()

    def test_info_reaches_file_and_carries_context(self) -> None:
        configure_logging(self.settings, "execution-node")
        log = logging.getLogger("awb.rpc")
        with bind(operator="alice", session="s_9f2"):
            log.info("session opened")
        # logging 是同步的：写完这里立刻读文件即可。
        text = log_file_path(self.settings, "execution-node").read_text(encoding="utf-8")
        self.assertIn("op=alice sess=s_9f2 session opened", text)
        row = parse_log_line(text.strip().splitlines()[-1])
        assert row is not None
        self.assertEqual(row["operator"], "alice")
        self.assertEqual(row["logger"], "awb.rpc")

    def test_info_is_not_dropped(self) -> None:
        # 回归锁定：没有 root handler 时 INFO 会被静默丢弃（本项目的老毛病）。
        configure_logging(self.settings, "execution-node")
        self.assertTrue(logging.getLogger("awb.rpc").hasHandlers())
        self.assertLessEqual(logging.getLogger().getEffectiveLevel(), logging.INFO)

    def test_credentials_are_redacted(self) -> None:
        """日志既落盘又进管理端页面，请求里带的凭证不能跟着进去。

        真 lab 上 WS 行会带 ``?token=<节点票>``；在 stderr 上是一闪而过，落盘后
        就是一份可抄走的长期凭证。脱敏要覆盖它，且不能碰正常内容。
        """
        configure_logging(self.settings, "execution-node")
        log = logging.getLogger("uvicorn.error")
        log.info('WS /codex-app-server?token=eyJhbGciOiJIUzI1NiJ9.payload.sig [accepted]')
        log.info("normal line: daemon ready session=abc123")
        text = log_file_path(self.settings, "execution-node").read_text(encoding="utf-8")
        self.assertNotIn("eyJhbGciOiJIUzI1NiJ9", text)
        self.assertIn("token=<redacted>", text)
        self.assertIn("normal line: daemon ready session=abc123", text)

    def test_level_from_settings(self) -> None:
        self.settings.log_level = "warning"
        configure_logging(self.settings, "execution-node")
        self.assertEqual(logging.getLogger().getEffectiveLevel(), logging.WARNING)
        self.assertEqual(normalize_level("debug"), logging.DEBUG)
        self.assertEqual(normalize_level("nonsense"), logging.INFO)


class DailyRotationTests(unittest.TestCase):
    """按天切 / 单日上限续卷 / 按天保留 —— 全仓唯一一套日志治理规则。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _handler(self, **kw):
        h = DailyFileHandler(self.dir, "node", **kw)
        h.setFormatter(AwbFormatter("%(message)s"))
        return h

    @staticmethod
    def _emit(handler, msg, created):
        record = logging.LogRecord("awb.rpc", logging.INFO, "x", 1, msg, None, None)
        record.created = created
        handler.emit(record)

    def test_splits_by_utc_day(self) -> None:
        handler = self._handler()
        self._emit(handler, "day1", 1_700_000_000.0)   # 2023-11-14 UTC
        self._emit(handler, "day2", 1_700_086_400.0)   # +1 天
        handler.close()
        names = sorted(p.name for p in self.dir.glob("*.log*"))
        self.assertEqual(names, ["node-2023-11-14.log", "node-2023-11-15.log"])

    def test_rolls_within_day_past_size_cap(self) -> None:
        handler = self._handler(max_bytes_per_day=12, max_daily_backups=3)
        for i in range(6):
            self._emit(handler, f"line{i}-padding", 1_700_000_000.0)
        handler.close()
        names = sorted(p.name for p in self.dir.glob("*.log*"))
        # 单日上限 + 最多 3 卷：不再无限滚。
        self.assertLessEqual(len(names), 4)
        self.assertTrue(any(n.endswith(".log.1") for n in names))

    def test_prune_by_day(self) -> None:
        (self.dir / "node-2020-01-01.log").write_text("old", encoding="utf-8")
        (self.dir / "node-2020-01-02.log.1").write_text("old", encoding="utf-8")
        (self.dir / "node-2026-09-14.log").write_text("new", encoding="utf-8")
        (self.dir / "unrelated-2020-01-01.log").write_text("other role", encoding="utf-8")
        removed = prune_daily_logs(self.dir, "node", retention_days=30, now=1_760_000_000.0)
        self.assertEqual(removed, 2)
        remaining = sorted(p.name for p in self.dir.glob("*.log*"))
        # 别的 role 不归它管。
        self.assertIn("node-2026-09-14.log", remaining)
        self.assertIn("unrelated-2020-01-01.log", remaining)
        self.assertNotIn("node-2020-01-01.log", remaining)

    def test_parse_daily_name(self) -> None:
        self.assertEqual(parse_daily_name("control-plane-2026-09-14.log"), "2026-09-14")
        self.assertEqual(parse_daily_name("execution-node-2026-09-14.log.2"), "2026-09-14")
        self.assertIsNone(parse_daily_name("helper.log"))
        self.assertIsNone(parse_daily_name("op_42.log"))

    def test_migrate_legacy_undated_file(self) -> None:
        """旧的无日期 <role>.log 并进按天命名，不留混淆项。"""
        import os

        legacy = self.dir / "node.log"
        legacy.write_text("old\n", encoding="utf-8")
        os.utime(legacy, (1_700_000_000.0, 1_700_000_000.0))  # 2023-11-14 UTC
        target = migrate_legacy_log_file(self.dir, "node")
        assert target is not None
        self.assertEqual(target.name, "node-2023-11-14.log")
        self.assertEqual(target.read_text(encoding="utf-8"), "old\n")
        self.assertFalse(legacy.exists())

    def test_migrate_merges_when_same_day_exists(self) -> None:
        import os

        legacy = self.dir / "node.log"
        legacy.write_text("second\n", encoding="utf-8")
        os.utime(legacy, (1_700_000_000.0, 1_700_000_000.0))
        existing = self.dir / "node-2023-11-14.log"
        existing.write_text("first\n", encoding="utf-8")
        migrate_legacy_log_file(self.dir, "node")
        self.assertIn("first", existing.read_text(encoding="utf-8"))
        self.assertIn("second", existing.read_text(encoding="utf-8"))


class DaemonRotationTests(unittest.TestCase):
    """daemon 日志：copytruncate 归档（不能改名，daemon 自己持有 fd）。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.now = 1_760_000_000.0  # 2025-10-09 UTC

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _log(self, name: str, text: str, mtime: float) -> Path:
        p = self.dir / name
        p.write_text(text, encoding="utf-8")
        import os

        os.utime(p, (mtime, mtime))
        return p

    def test_archives_stale_and_clears_current(self) -> None:
        p = self._log("op_1.log", "yesterday\n", self.now - 2 * 86400)
        archive = rotate_daemon_log(p, label="ccmgr", now=self.now)
        assert archive is not None
        # 归档名用子系统名，不是 operator id —— operator 目录已经说明是谁的。
        self.assertTrue(archive.name.startswith("ccmgr-"), archive.name)
        self.assertEqual(archive.read_text(encoding="utf-8"), "yesterday\n")
        # 当前文件被清空、但文件本身还在（daemon 的 fd 仍有效）。
        self.assertEqual(p.read_text(encoding="utf-8"), "")

    def test_today_file_untouched(self) -> None:
        p = self._log("op_1.log", "today\n", self.now - 60)
        self.assertIsNone(rotate_daemon_log(p, now=self.now))
        self.assertEqual(p.read_text(encoding="utf-8"), "today\n")

    def test_empty_file_skipped(self) -> None:
        p = self._log("op_1.log", "", self.now - 2 * 86400)
        self.assertIsNone(rotate_daemon_log(p, now=self.now))

    def test_prune_archives(self) -> None:
        self._log("op_1-2020-01-01.log", "old", self.now)
        self._log("op_1-2025-10-08.log", "recent", self.now)
        removed = prune_daemon_logs(self.dir, retention_days=30, now=self.now)
        self.assertEqual(removed, 1)
        self.assertFalse((self.dir / "op_1-2020-01-01.log").exists())
        self.assertTrue((self.dir / "op_1-2025-10-08.log").exists())

    def test_prune_leaves_current_file(self) -> None:
        # 当前日志名是 op_1.log，没有日期，不该被保留期误删。
        self._log("op_1.log", "live", self.now - 100 * 86400)
        prune_daemon_logs(self.dir, retention_days=30, now=self.now)
        self.assertTrue((self.dir / "op_1.log").exists())


class NoiseFilterTests(unittest.TestCase):
    def test_health_and_heartbeat_dropped(self) -> None:
        f = NoiseFilter()
        for path in ("/health", "/ready", "/node/heartbeat", "/health?x=1"):
            rec = logging.LogRecord(
                "uvicorn.access", logging.INFO, "x", 1, "%s %s %s",
                ("1.2.3.4:1", "GET", path, "HTTP/1.1", 200), None,
            )
            self.assertFalse(f.filter(rec), path)
        for path in ("/rpc", "/admin/", "/auth/login"):
            rec = logging.LogRecord(
                "uvicorn.access", logging.INFO, "x", 1, "%s %s %s",
                ("1.2.3.4:1", "POST", path, "HTTP/1.1", 200), None,
            )
            self.assertTrue(f.filter(rec), path)


if __name__ == "__main__":
    unittest.main()
