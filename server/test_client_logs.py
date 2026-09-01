"""client_logs 落盘端：形状校验、追加、体量闸、保留期清理。"""

import json
import os
import tempfile
import time
import unittest
from pathlib import Path

from awb_server import client_logs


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
        from awb_server.config import Settings
        from awb_server.rpc import RpcRouter
        from awb_server.store import AuthContext, Operator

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
        from awb_server.store import AuthContext

        with self.assertRaises(HTTPException):
            self.router.dispatch(
                AuthContext(kind="admin", operator=None),
                "client_log_upload",
                {"meta": _meta(), "logs": _logs()},
            )
        self.assertFalse((Path(self.tmp.name) / "client-logs").exists())

    def test_bad_payload_becomes_rpc_error_not_crash(self):
        from awb_server.rpc import RpcError

        with self.assertRaises(RpcError) as caught:
            self.router.dispatch(
                self.ctx, "client_log_upload", {"meta": _meta("../evil"), "logs": _logs()}
            )
        self.assertEqual(caught.exception.http_status, 400)


if __name__ == "__main__":
    unittest.main()
