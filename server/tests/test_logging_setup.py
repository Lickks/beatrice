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
    configure_logging,
    log_file_path,
    normalize_level,
    parse_log_line,
    reset_logging,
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


if __name__ == "__main__":
    unittest.main()
