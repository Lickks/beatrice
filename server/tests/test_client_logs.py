"""client_logs 落盘端：形状校验、追加、体量闸、保留期清理。"""

import json
import os
import tempfile
import time
import unittest
from pathlib import Path

from awb_server.admin import client_logs


def _meta(code="AB23-CD45", **extra):
    base = {
        "uploadCode": code,
        "deviceId": "dev-1",
        "appVersion": "0.3.0",
        "platform": "win32",
        "reason": "manual",
    }
    base.update(extra)
    return base


def _logs(n=2):
    return [
        {"ts": "2026-09-01T10:00:0%d+08:00" % i, "level": "info", "src": "main", "scope": "s", "msg": "m%d" % i}
        for i in range(n)
    ]


class StoreBatchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def _dir(self, code="AB23-CD45", day=None):
        day = day or time.strftime("%Y-%m-%d", time.gmtime())
        return self.data / "client-logs" / day / code

    def test_writes_meta_and_logs(self):
        stored = client_logs.store_batch(self.data, "marcus", {"meta": _meta(), "logs": _logs()})
        self.assertEqual(stored.records, 2)
        target = self._dir()
        meta = json.loads((target / "meta.json").read_text())
        self.assertEqual(meta["operator"], "marcus")
        self.assertEqual(meta["uploadCode"], "AB23-CD45")
        lines = (target / "logs.jsonl").read_text().strip().split("\n")
        self.assertEqual(len(lines), 2)
        self.assertEqual(json.loads(lines[0])["msg"], "m0")

    def test_second_batch_appends_same_file(self):
        client_logs.store_batch(self.data, "marcus", {"meta": _meta(), "logs": _logs(2)})
        client_logs.store_batch(self.data, "marcus", {"meta": _meta(), "logs": _logs(3)})
        lines = (self._dir() / "logs.jsonl").read_text().strip().split("\n")
        self.assertEqual(len(lines), 5)

    def test_files_are_private(self):
        client_logs.store_batch(self.data, "marcus", {"meta": _meta(), "logs": _logs()})
        target = self._dir()
        self.assertEqual(os.stat(target / "logs.jsonl").st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(target / "meta.json").st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(target).st_mode & 0o777, 0o700)

    def test_rejects_bad_upload_code(self):
        # 路径穿越与形状不合的编号都必须在落盘前被挡掉。
        for bad in ("../../etc", "AB23CD45", "ab23-cd45!", "", "AB2O-CD45"):
            with self.assertRaises(client_logs.ClientLogError):
                client_logs.store_batch(self.data, "marcus", {"meta": _meta(bad), "logs": _logs()})
        self.assertFalse((self.data / "client-logs").exists())

    def test_rejects_empty_and_oversized(self):
        with self.assertRaises(client_logs.ClientLogError):
            client_logs.store_batch(self.data, "marcus", {"meta": _meta(), "logs": []})
        too_many = [{"ts": "t", "level": "info", "src": "main", "scope": "s", "msg": "x"}] * (
            client_logs.MAX_LOGS_PER_BATCH + 1
        )
        with self.assertRaises(client_logs.ClientLogError):
            client_logs.store_batch(self.data, "marcus", {"meta": _meta(), "logs": too_many})

    def test_drops_unknown_fields(self):
        client_logs.store_batch(
            self.data,
            "marcus",
            {
                "meta": _meta(secret="should-not-land"),
                "logs": [{"ts": "t", "level": "info", "src": "main", "scope": "s", "msg": "m", "extra": "nope"}],
            },
        )
        target = self._dir()
        self.assertNotIn("secret", (target / "meta.json").read_text())
        self.assertNotIn("nope", (target / "logs.jsonl").read_text())

    def test_prune_removes_expired_days(self):
        root = self.data / "client-logs"
        old = root / "2020-01-01" / "AB23-CD45"
        old.mkdir(parents=True)
        (old / "logs.jsonl").write_text("{}\n")
        keep = root / time.strftime("%Y-%m-%d", time.gmtime())
        keep.mkdir(parents=True, exist_ok=True)
        self.assertEqual(client_logs.prune(self.data), 1)
        self.assertFalse((root / "2020-01-01").exists())
        self.assertTrue(keep.exists())


class RpcIntegrationTest(unittest.TestCase):
    """`client_log_upload` 走 RpcRouter：operator 才能调，错误码要能被客户端区分。"""

    def setUp(self):
        from unittest.mock import MagicMock
        from awb_server.core.config import Settings
        from awb_server.app.rpc import RpcRouter
        from awb_server.core.store import AuthContext, Operator

        self.tmp = tempfile.TemporaryDirectory()
        self.router = RpcRouter(
            MagicMock(), settings=Settings(data_dir=Path(self.tmp.name))
        )
        self.ctx = AuthContext(
            kind="operator",
            operator=Operator(
                id="op-1",
                name="marcus",
                display_name="Marcus",
                personal_root="/operators/marcus",
                created_at="2026-09-01T00:00:00Z",
            ),
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_operator_upload_lands_on_disk(self):
        result = self.router.dispatch(
            self.ctx, "client_log_upload", {"meta": _meta(), "logs": _logs()}
        )
        self.assertEqual(result["uploadCode"], "AB23-CD45")
        self.assertEqual(result["records"], 2)
        day = time.strftime("%Y-%m-%d", time.gmtime())
        target = Path(self.tmp.name) / "client-logs" / day / "AB23-CD45"
        self.assertTrue((target / "logs.jsonl").exists())

    def test_admin_context_is_rejected(self):
        # 上报是 operator 行为；admin token 不该能借这条路径往磁盘写。
        # require_operator 抛 HTTPException(403),与其它 operator 方法一致。
        from fastapi import HTTPException
        from awb_server.core.store import AuthContext

        with self.assertRaises(HTTPException):
            self.router.dispatch(
                AuthContext(kind="admin", operator=None),
                "client_log_upload",
                {"meta": _meta(), "logs": _logs()},
            )
        self.assertFalse((Path(self.tmp.name) / "client-logs").exists())

    def test_bad_payload_becomes_rpc_error_not_crash(self):
        from awb_server.app.rpc import RpcError

        with self.assertRaises(RpcError) as caught:
            self.router.dispatch(
                self.ctx, "client_log_upload", {"meta": _meta("../evil"), "logs": _logs()}
            )
        self.assertEqual(caught.exception.http_status, 400)


class ListAndReadTest(unittest.TestCase):
    """管理端查询侧：倒序、按编号/账号过滤、路径校验、截断。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name)
        # 三条记录，跨两天，两个 operator。
        for day, code, op, ts in (
            ("2026-08-30", "AB23-CD45", "marcus", 100),
            ("2026-09-01", "EF67-GH89", "marcus", 300),
            ("2026-09-01", "JK23-MN45", "alice", 200),
        ):
            d = self.data / "client-logs" / day / code
            d.mkdir(parents=True)
            (d / "meta.json").write_text(
                json.dumps({"uploadCode": code, "operator": op, "receivedAt": ts}), encoding="utf-8"
            )
            (d / "logs.jsonl").write_text('{"msg":"%s"}\n' % code, encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def test_lists_newest_first_within_day_order(self):
        rows = client_logs.list_uploads(self.data)
        self.assertEqual([r["uploadCode"] for r in rows][0:2], ["JK23-MN45", "EF67-GH89"])
        self.assertEqual(len(rows), 3)
        self.assertTrue(all(r["bytes"] > 0 for r in rows))

    def test_filter_by_operator(self):
        rows = client_logs.list_uploads(self.data, operator="alice")
        self.assertEqual([r["uploadCode"] for r in rows], ["JK23-MN45"])

    def test_code_filter_tolerates_case_and_missing_dash(self):
        # 编号是用户**口述**给管理员的,不该要求一字不差地敲回来。
        for query in ("ef67-gh89", "EF67GH89", "ef67gh89", "EF67"):
            rows = client_logs.list_uploads(self.data, code=query)
            self.assertEqual([r["uploadCode"] for r in rows], ["EF67-GH89"], query)

    def test_entry_without_body_is_not_listed(self):
        (self.data / "client-logs" / "2026-09-01" / "EF67-GH89" / "logs.jsonl").unlink()
        codes = [r["uploadCode"] for r in client_logs.list_uploads(self.data)]
        self.assertNotIn("EF67-GH89", codes)

    def test_broken_meta_still_lists_the_body(self):
        # meta 坏了不该让整条记录消失 —— 正文才是排障要的东西。
        (self.data / "client-logs" / "2026-09-01" / "EF67-GH89" / "meta.json").write_text("{bad", encoding="utf-8")
        codes = [r["uploadCode"] for r in client_logs.list_uploads(self.data)]
        self.assertIn("EF67-GH89", codes)

    def test_read_returns_body(self):
        got = client_logs.read_upload(self.data, "2026-09-01", "EF67-GH89")
        self.assertIn("EF67-GH89", got["text"])
        self.assertFalse(got["truncated"])

    def test_read_rejects_path_traversal(self):
        for day, code in (("../..", "AB23-CD45"), ("2026-09-01", "../../etc"), ("not-a-day", "AB23-CD45")):
            with self.assertRaises(client_logs.ClientLogError):
                client_logs.read_upload(self.data, day, code)

    def test_read_missing_upload_reports_not_found(self):
        with self.assertRaises(client_logs.ClientLogError) as caught:
            client_logs.read_upload(self.data, "2026-09-01", "ZZ23-ZZ45")
        self.assertEqual(caught.exception.code, "client_log_not_found")

    def test_read_truncates_oversized_body_on_a_line_boundary(self):
        target = self.data / "client-logs" / "2026-09-01" / "EF67-GH89" / "logs.jsonl"
        line = '{"msg":"%s"}\n' % ("x" * 1000)
        target.write_text(line * 6000, encoding="utf-8")  # > 4MB
        got = client_logs.read_upload(self.data, "2026-09-01", "EF67-GH89")
        self.assertTrue(got["truncated"])
        # 截断不得留下半行:每一行都要能解析。
        for raw in got["text"].splitlines():
            json.loads(raw)

    def test_list_on_empty_root(self):
        self.assertEqual(client_logs.list_uploads(Path(self.tmp.name) / "nope"), [])


class NodeOpsDispatchTest(unittest.TestCase):
    """节点侧 admin 方法要能被 dispatch 到（控制面扇出就是打这两个）。"""

    def setUp(self):
        from unittest.mock import MagicMock
        from awb_server.core.config import Settings
        from awb_server.nodes.node_ops import NodeOperations

        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name)
        client_logs.store_batch(self.data, "marcus", {"meta": _meta(), "logs": _logs()})
        self.ops = NodeOperations(
            MagicMock(),
            projections=MagicMock(),
            resources=MagicMock(),
            ccmgr=MagicMock(),
            procs=MagicMock(),
            settings=Settings(data_dir=self.data),
            admin=MagicMock(),
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_list_dispatch(self):
        result = self.ops.dispatch("client_log_list", {})
        self.assertEqual([r["uploadCode"] for r in result["uploads"]], ["AB23-CD45"])

    def test_read_dispatch(self):
        day = time.strftime("%Y-%m-%d", time.gmtime())
        result = self.ops.dispatch("client_log_read", {"day": day, "code": "AB23-CD45"})
        self.assertIn("m0", result["text"])

    def test_read_missing_becomes_node_ops_error(self):
        from awb_server.nodes.node_ops import NodeOpsError

        day = time.strftime("%Y-%m-%d", time.gmtime())
        with self.assertRaises(NodeOpsError):
            self.ops.dispatch("client_log_read", {"day": day, "code": "ZZ23-ZZ45"})


if __name__ == "__main__":
    unittest.main()
