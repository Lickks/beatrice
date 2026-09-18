"""operator_diagnostics：日志文件的白名单、规范名、按天清单与单文件下载。

锁住的判据：
- 进程日志按 ``op=<用户名>`` 过滤，别人的行不进来；
- Traceback 续行挂到上一条记录（不然堆栈丢了，排障最需要的恰恰是那一串）；
- 时间窗（since_ms）真的在过滤；
- **规范名** ``<归属>-<日期>.<扩展名>``：daemon 当前文件不带日期也要补上；
- 客户端上报按 **user_id** 筛（可能落在别的节点的账号上）；
- 越界/猜测的 ``rel`` 查不到（白名单派生，不拼路径）。
"""

from __future__ import annotations

import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path

from awb_common.admin import operator_diagnostics as diag


def _line(ts: str, level: str, operator: str, msg: str, session: str = "") -> str:
    ctx = f"op={operator} " + (f"sess={session} " if session else "")
    return f"{ts} {level} awb.rpc {ctx}{msg}"


def _today() -> str:
    return time.strftime("%Y-%m-%d", time.gmtime())


def _recent(seconds_ago: int = 60) -> str:
    """最近 N 秒前的时间戳。

    用例里的行必须落在 ``read_node_log`` 的默认窗口内：``since_ms=0`` 不是「不设
    下限」，而是走 ``_DEFAULT_SINCE_MS``（最近 24 小时）。写死日期的话，过了那天
    这些行就整片读不到，断言变成「0 != 2」，看起来像过滤逻辑坏了。
    """
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() - seconds_ago)) + ".000Z"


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
                    _line(_recent(120), "INFO", "alice", "a1", "s1"),
                    _line(_recent(90), "INFO", "bob", "b1"),
                    _line(_recent(60), "ERROR", "alice", "a2", "s1"),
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
            _line(_recent(60), "ERROR", "alice", "boom")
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
        self._write("execution-node.log.1", _line(_recent(120), "WARNING", "alice", "rotated") + "\n")
        self._write("execution-node.log", _line(_recent(60), "INFO", "alice", "current") + "\n")
        result = diag.read_node_log(self.data, "alice", since_ms=0)
        self.assertEqual({row["msg"] for row in result["lines"]}, {"rotated", "current"})

    def test_until_bounds_the_window(self) -> None:
        """按天看账号时用 [since, until) 圈住那一天：第二天的行不该混进来。"""
        self._write(
            "execution-node.log",
            _line("2026-09-14T23:00:00.000Z", "INFO", "alice", "day1") + "\n"
            + _line("2026-09-15T01:00:00.000Z", "INFO", "alice", "day2") + "\n",
        )
        day1_start = int(datetime(2026, 9, 14, tzinfo=timezone.utc).timestamp() * 1000)
        result = diag.read_node_log(
            self.data, "alice", since_ms=day1_start, until_ms=day1_start + 86_400_000
        )
        self.assertEqual([row["msg"] for row in result["lines"]], ["day1"])


class HousekeepMigratesNamesTests(unittest.TestCase):
    """启动期治理也做命名归一：不然长年不用的账号会一直留着升级前的名字。

    daemon spawn 时那次迁移只覆盖被起过的账号——没在跑的账号目录里两种主干并存，
    ``ls`` 看不懂谁是谁。放启动期做一次，重启即全部归一。
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_startup_housekeep_migrates_idle_account(self) -> None:
        """从没被起过 daemon 的账号也要被迁到规范名。"""
        root = self.data / "operators" / "alice"
        (root / "state" / "ccmgr").mkdir(parents=True)
        (root / "state" / "ssh").mkdir(parents=True)
        (root / "state" / "ccmgr" / "op_deadbeef.log").write_text("old cc\n", encoding="utf-8")
        (root / "state" / "ssh" / "helper.log").write_text("old ssh\n", encoding="utf-8")
        op = _FakeOperator("op_deadbeef", "alice", home_dir=str(root / "home"))

        class _Store:
            @staticmethod
            def list_operators():
                return [op]

        diag.housekeep_daemon_logs(_Store())

        ccmgr = sorted(p.name for p in (root / "state" / "ccmgr").glob("*.log"))
        ssh = sorted(p.name for p in (root / "state" / "ssh").glob("*.log"))
        # 遗留名消失，只剩规范名。
        self.assertEqual(ccmgr, ["ccmgr.log"])
        self.assertEqual(ssh, ["ssh-helper.log"])

    def test_store_failure_does_not_raise(self) -> None:
        class _Store:
            @staticmethod
            def list_operators():
                raise RuntimeError("db down")

        self.assertEqual(
            diag.housekeep_daemon_logs(_Store()),
            {"rotated": 0, "pruned": 0, "migrated": 0},
        )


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
        (root / "ccmgr" / "ccmgr.log").write_text("[cc-mgr][info] cc ready\n", encoding="utf-8")
        (root / "codex" / "codex.log").write_text("[codex] codex ready\n", encoding="utf-8")
        (root / "ssh" / "ssh-helper.log").write_text("[ssh] helper ready\n", encoding="utf-8")

        rows = diag.read_daemon_logs_by_name(self.data, "alice")
        self.assertEqual({row["name"] for row in rows}, {"ccmgr", "codex", "ssh-helper"})
        by_name = {row["name"]: row for row in rows}
        self.assertIn("cc ready", by_name["ccmgr"]["text"])

    def test_missing_daemon_logs_is_empty(self) -> None:
        self.assertEqual(diag.read_daemon_logs_by_name(self.data, "nobody"), [])

    def test_archives_are_bounded_to_current_plus_latest(self) -> None:
        """daemon 按天归档后会越攒越多；诊断只取「当前 + 最近一份归档」，别把 30 天全带上。

        回归锁定：曾经用 ``ccmgr/*.log`` 全 glob，30 天 × 3 子系统的正文会一起塞进诊断响应。
        """
        root = self.data / "operators" / "alice" / "state"
        (root / "ccmgr").mkdir(parents=True)
        (root / "ccmgr" / "ccmgr.log").write_text("", encoding="utf-8")  # 刚跨天被清空
        for day in ("2026-09-10", "2026-09-12", "2026-09-14"):
            (root / "ccmgr" / f"ccmgr-{day}.log").write_text(f"ccmgr {day}\n", encoding="utf-8")
        (root / "codex").mkdir(parents=True)
        (root / "codex" / "codex.log").write_text("codex current\n", encoding="utf-8")

        rows = diag.read_daemon_logs_by_name(self.data, "alice")
        names = sorted(Path(row["path"]).name for row in rows)
        # 空的当前文件跳过 → cc-mgr 只留最近归档；codex 只有当前文件。
        self.assertEqual(names, ["ccmgr-2026-09-14.log", "codex.log"])
        ccmgr = next(r for r in rows if r["name"] == "ccmgr")
        self.assertIn("2026-09-14", ccmgr["text"])


class ExportDayTests(unittest.TestCase):
    """「下载这一天」：只收指定日期的原始文件，不把别的日子混进来。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _decoded(self, blob: dict) -> bytes:
        import base64

        return base64.b64decode(blob["b64"])

    def test_service_logs_only_given_day(self) -> None:
        logs = self.data / "logs"
        logs.mkdir(parents=True)
        (logs / "node_a-2026-09-14.log").write_text("day14\n", encoding="utf-8")
        (logs / "node_a-2026-09-14.log.1").write_text("day14 extra\n", encoding="utf-8")
        (logs / "node_a-2026-09-15.log").write_text("day15\n", encoding="utf-8")
        (logs / "control-plane-2026-09-14.log").write_text("cp day14\n", encoding="utf-8")

        files = diag.collect_day_files(self.data, date="2026-09-14", service=True)
        names = sorted(f["name"] for f in files)
        # 只收 09-14；09-15 不进来。
        self.assertEqual(
            names,
            ["control-plane-2026-09-14.log", "node_a-2026-09-14.log", "node_a-2026-09-14.log.1"],
        )
        self.assertIn(b"day14", self._decoded(next(f for f in files if f["name"] == "node_a-2026-09-14.log")))

    def test_operator_daemons_only_given_day(self) -> None:
        root = self.data / "operators" / "alice"
        (root / "state" / "ccmgr").mkdir(parents=True)
        (root / "state" / "codex").mkdir(parents=True)
        (root / "state" / "ccmgr" / "ccmgr.log").write_text("current cc\n", encoding="utf-8")
        (root / "state" / "ccmgr" / "ccmgr-2026-09-14.log").write_text("archived day14\n", encoding="utf-8")
        (root / "state" / "ccmgr" / "ccmgr-2026-09-10.log").write_text("archived day10\n", encoding="utf-8")
        (root / "state" / "codex" / "codex.log").write_text("codex current\n", encoding="utf-8")

        op = _FakeOperator("op-1", "alice", home_dir=str(root / "home"))
        files = diag.collect_day_files(self.data, date="2026-09-14", operator_rows=[op])
        names = sorted(f["name"] for f in files)
        # 当天的归档必在；09-10 的归档不进来。当前文件只承载今天的内容，查过去某天不带它。
        self.assertIn("alice-ccmgr-2026-09-14.log", names)
        self.assertNotIn("alice-ccmgr-2026-09-10.log", names)
        self.assertNotIn("alice-codex-2026-09-14.log", names)

    def test_current_daemon_file_included_for_today(self) -> None:
        """查**今天**时当前文件要在：它承载的就是今天的内容（归档还没发生）。"""
        root = self.data / "operators" / "alice"
        (root / "state" / "ccmgr").mkdir(parents=True)
        (root / "state" / "ccmgr" / "ccmgr.log").write_text("today\n", encoding="utf-8")
        op = _FakeOperator("op-1", "alice", home_dir=str(root / "home"))

        files = diag.collect_day_files(self.data, date=_today(), operator_rows=[op])
        names = [f["name"] for f in files]
        self.assertEqual(names, ["alice-ccmgr-%s.log" % _today()])

    def test_skips_oversize_files(self) -> None:
        from awb_common.admin import operator_diagnostics as d

        logs = self.data / "logs"
        logs.mkdir(parents=True)
        big = logs / "node_a-2026-09-14.log"
        big.write_bytes(b"x" * (d.EXPORT_MAX_BYTES_PER_FILE + 1))
        self.assertEqual(diag.collect_day_files(self.data, date="2026-09-14", service=True), [])


class FileListAndDownloadTests(unittest.TestCase):
    """页面单位是「文件」：先清单，再按 rel 下载某一个。rel 只当查表键，不拼路径。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_list_then_download_service_log(self) -> None:
        logs = self.data / "logs"
        logs.mkdir(parents=True)
        # 用 bytes 写，避免 Windows 文本模式把 \n 翻成 \r\n 影响字节数断言。
        (logs / "node_a-2026-09-14.log").write_bytes(b"hello day14\n")
        (logs / "node_a-2026-09-15.log").write_bytes(b"day15\n")

        rows = diag.list_day_files(self.data, date="2026-09-14", service=True)
        self.assertEqual([r["rel"] for r in rows], ["logs/node_a-2026-09-14.log"])
        self.assertEqual(rows[0]["bytes"], len(b"hello day14\n"))
        self.assertEqual(rows[0]["name"], "node_a-2026-09-14.log")
        self.assertEqual(rows[0]["owner"], "node_a")

        got = diag.read_day_file_bytes(
            self.data, date="2026-09-14", rel="logs/node_a-2026-09-14.log", service=True
        )
        assert got is not None
        self.assertEqual(got["name"], "node_a-2026-09-14.log")
        self.assertIn(b"hello day14", self._decoded(got))

    @staticmethod
    def _decoded(blob: dict) -> bytes:
        import base64

        return base64.b64decode(blob["b64"])

    def test_download_rejects_rel_outside_whitelist(self) -> None:
        logs = self.data / "logs"
        logs.mkdir(parents=True)
        (logs / "node_a-2026-09-14.log").write_text("x\n", encoding="utf-8")
        # 越界路径、其它日期的文件、不存在的名字——都查不到（白名单派生的，不拼路径）。
        for bad in ("../../etc/passwd", "logs/node_a-2026-09-15.log", "logs/nope.log"):
            self.assertIsNone(
                diag.read_day_file_bytes(
                    self.data, date="2026-09-14", rel=bad, service=True
                ),
                bad,
            )

    def test_client_uploads_listed_with_canonical_name(self) -> None:
        day = self.data / "client-logs" / "2026-09-14"
        (day / "AB23-CD45").mkdir(parents=True)
        (day / "AB23-CD45" / "logs.jsonl").write_text("{}\n", encoding="utf-8")
        (day / "AB23-CD45" / "meta.json").write_text('{"operator": "op-1"}', encoding="utf-8")
        (day / "ZZ99-ZZ99").mkdir(parents=True)
        (day / "ZZ99-ZZ99" / "logs.jsonl").write_text("{}\n", encoding="utf-8")
        (day / "ZZ99-ZZ99" / "meta.json").write_text('{"operator": "op-2"}', encoding="utf-8")

        op = _FakeOperator("op-1", "alice", home_dir=str(self.data / "operators" / "alice" / "home"))
        rows = diag.list_day_files(
            self.data, date="2026-09-14", operator_rows=[op], operator_ids=frozenset({"op-1"})
        )
        # 只该看到 op-1 的那份；op-2 的不进来。名字是规范名，归属段是用户名。
        self.assertEqual([r["rel"] for r in rows], ["client/AB23-CD45/logs.jsonl"])
        self.assertEqual(rows[0]["name"], "alice-client-AB23-CD45-2026-09-14.jsonl")
        self.assertEqual(rows[0]["owner"], "alice")
        self.assertEqual(rows[0]["kind"], "client")

    def test_no_filter_collects_every_upload(self) -> None:
        """``operator_ids=None`` 是全收（「全部归属」用），不是「本节点账号」。"""
        day = self.data / "client-logs" / "2026-09-14"
        for code, op_id in (("AB23-CD45", "op-1"), ("ZZ99-ZZ99", "op-away")):
            (day / code).mkdir(parents=True)
            (day / code / "logs.jsonl").write_text("{}\n", encoding="utf-8")
            (day / code / "meta.json").write_text('{"operator": "%s"}' % op_id, encoding="utf-8")
        rows = diag.list_day_files(self.data, date="2026-09-14")
        self.assertEqual(sorted(r["rel"] for r in rows), [
            "client/AB23-CD45/logs.jsonl", "client/ZZ99-ZZ99/logs.jsonl",
        ])

    def test_empty_id_set_collects_no_upload(self) -> None:
        """空集 = 不收上报（只看服务日志时用）。"""
        day = self.data / "client-logs" / "2026-09-14"
        (day / "AB23-CD45").mkdir(parents=True)
        (day / "AB23-CD45" / "logs.jsonl").write_text("{}\n", encoding="utf-8")
        (day / "AB23-CD45" / "meta.json").write_text('{"operator": "op-1"}', encoding="utf-8")
        self.assertEqual(
            diag.list_day_files(self.data, date="2026-09-14", operator_ids=frozenset()), []
        )

    def test_legacy_current_file_does_not_duplicate_canonical_name(self) -> None:
        """升级前进来的 ``<operator_id>.log`` 与现行 ``<子系统>.log`` 只能出现一次。

        两者内容不同、规范名却相同（都补上同一个子系统段），同时列出会让下载互相覆盖。
        优先现行名。
        """
        root = self.data / "operators" / "alice"
        (root / "state" / "ccmgr").mkdir(parents=True)
        (root / "state" / "ccmgr" / "ccmgr.log").write_text("canonical\n", encoding="utf-8")
        (root / "state" / "ccmgr" / "op-1.log").write_text("legacy\n", encoding="utf-8")
        op = _FakeOperator("op-1", "alice", home_dir=str(root / "home"))

        rows = diag.list_day_files(self.data, date=_today(), operator_rows=[op])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["name"], "alice-ccmgr-%s.log" % _today())
        got = diag.read_day_file_bytes(
            self.data, date=_today(), rel=rows[0]["rel"], operator_rows=[op]
        )
        assert got is not None
        self.assertIn(b"canonical", self._decoded(got))

    def test_legacy_current_file_still_listed_before_migration(self) -> None:
        """还没被迁移合并时（daemon 自升级后没重启过），遗留文件仍要能下到。"""
        root = self.data / "operators" / "alice"
        (root / "state" / "ccmgr").mkdir(parents=True)
        (root / "state" / "ccmgr" / "op-1.log").write_text("legacy only\n", encoding="utf-8")
        op = _FakeOperator("op-1", "alice", home_dir=str(root / "home"))

        rows = diag.list_day_files(self.data, date=_today(), operator_rows=[op])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["name"], "alice-ccmgr-%s.log" % _today())

    def test_client_upload_on_another_node_still_downloadable(self) -> None:
        """上报落在账号归属之外的节点（用户换过机器）：仍要能被找到并下载。

        这时本节点没有该账号的 operator 行，``_username`` 拿不到用户名，归属退回 **user_id**
        —— 名字不完美，但文件不能因此消失。
        """
        day = self.data / "client-logs" / "2026-09-14"
        (day / "AB23-CD45").mkdir(parents=True)
        (day / "AB23-CD45" / "logs.jsonl").write_text("{}\n", encoding="utf-8")
        (day / "AB23-CD45" / "meta.json").write_text('{"operator": "op-away"}', encoding="utf-8")

        rows = diag.list_day_files(
            self.data, date="2026-09-14", operator_ids=frozenset({"op-away"})
        )
        self.assertEqual([r["rel"] for r in rows], ["client/AB23-CD45/logs.jsonl"])
        self.assertEqual(rows[0]["name"], "op-away-client-AB23-CD45-2026-09-14.jsonl")


class _FakeOperator:
    """节点侧 Operator 的最小形状：name 存的是 user_id，username 从 personal_root 推。"""

    def __init__(self, op_id: str, username: str, *, home_dir: str | None = None) -> None:
        self.id = op_id
        self.name = op_id  # 节点侧 name 列 = user_id（历史约定）
        self.username = username
        self.personal_root = f"/data/operators/{username}"
        self.home_dir = home_dir or self.personal_root + "/home"
        self.display_name = "Marcus"


class CollectKeyTests(unittest.TestCase):
    """⚠️ 回归锁定：日志按 **username** 过滤，客户端上报存的是 **user_id**，两者不能混。

    节点侧 operators 表的 name 列存的是 user_id（不是用户名），username 只能从
    personal_root 末段取。这一条曾经把 op=<id> 写进日志、并用用户名去查客户端上报，
    两边都错——按用户名过滤日志会一行都匹配不到。
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data = Path(self._tmp.name)
        (self.data / "logs").mkdir(parents=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_filters_log_by_username(self) -> None:
        (self.data / "logs" / "node_a.log").write_text(
            _line(_recent(120), "INFO", "marcus", "real username") + "\n"
            + _line(_recent(60), "INFO", "op_deadbeef", "id, must not match") + "\n",
            encoding="utf-8",
        )
        result = diag.read_node_log(self.data, "marcus", since_ms=0)
        self.assertEqual([row["msg"] for row in result["lines"]], ["real username"])


if __name__ == "__main__":
    unittest.main()
