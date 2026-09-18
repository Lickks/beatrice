"""client_logs 落盘端：形状校验、追加、体量闸、保留期清理。"""

import json
import os
import tempfile
import time
import unittest
from pathlib import Path

import pytest
from awb_common.admin import client_logs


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

    @pytest.mark.skipif(os.name == "nt", reason='NTFS 不保留 0o600（落成 0o666），mode 位契约只在 POSIX 成立')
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
        from awb_common.config import Settings
        from awb_node.rpc import RpcRouter
        from awb_common.store.types import AuthContext, Operator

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
        from awb_common.store.types import AuthContext

        with self.assertRaises(HTTPException):
            self.router.dispatch(
                AuthContext(kind="admin", operator=None),
                "client_log_upload",
                {"meta": _meta(), "logs": _logs()},
            )
        self.assertFalse((Path(self.tmp.name) / "client-logs").exists())

    def test_bad_payload_becomes_rpc_error_not_crash(self):
        from awb_node.rpc import RpcError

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

    def test_broken_meta_still_lists_the_body(self):
        # meta 坏了不该让整条记录消失 —— 正文才是排障要的东西。
        (self.data / "client-logs" / "2026-09-01" / "EF67-GH89" / "meta.json").write_text("{bad", encoding="utf-8")
        codes = [r["uploadCode"] for r in client_logs.list_uploads(self.data)]
        self.assertIn("EF67-GH89", codes)

    def test_list_on_empty_root(self):
        self.assertEqual(client_logs.list_uploads(Path(self.tmp.name) / "nope"), [])


class NodeOpsDispatchTest(unittest.TestCase):
    """节点侧 admin 方法要能被 dispatch 到（控制面扇出就是打这个）。"""

    def setUp(self):
        from unittest.mock import MagicMock
        from awb_common.config import Settings
        from awb_common.node_ops import NodeOperations

        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name)
        client_logs.store_batch(self.data, "marcus", {"meta": _meta(), "logs": _logs()})
        self.ops = NodeOperations(
            MagicMock(),
            projections=MagicMock(),
            resources=MagicMock(),
            ccmgr=MagicMock(),
            codex=MagicMock(),
            procs=MagicMock(),
            settings=Settings(data_dir=self.data),
            admin=MagicMock(),
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_list_dispatch(self):
        result = self.ops.dispatch("client_log_list", {})
        self.assertEqual([r["uploadCode"] for r in result["uploads"]], ["AB23-CD45"])

    def test_client_scope_lists_upload_as_downloadable_file(self):
        """客户端上报的正文走「日志」页的文件下载，不再有单独的读取接口。

        ``scope=client`` 要能在**账号不在本节点注册**时也找到上报——用户在别的机器登录过，
        上报落在收到它的那台，那台未必持有该账号的 operator 行。
        """
        day = time.strftime("%Y-%m-%d", time.gmtime())
        listed = self.ops.dispatch(
            "log_day_list", {"date": day, "scope": "client", "user_id": "marcus"}
        )
        rels = [f["rel"] for f in listed["files"]]
        self.assertEqual(rels, ["client/AB23-CD45/logs.jsonl"])

        got = self.ops.dispatch(
            "log_file_download",
            {"date": day, "scope": "client", "user_id": "marcus", "rel": rels[0]},
        )
        import base64

        self.assertIn(b"m0", base64.b64decode(got["b64"]))
        # 本节点没有该账号的 operator 行，归属退回上报里记的 operator（user_id）。
        self.assertEqual(got["name"], "marcus-client-AB23-CD45-%s.jsonl" % day)

    def test_operator_scope_matches_upload_by_name_not_local_id(self):
        """⚠️ 回归锁定：上报里记的归属是 ``ctx.operator.name``，不是节点侧主键 ``.id``。

        节点侧 operators.id 是本地 ``op_`` 前缀，name 才是控制面的 user_id；上报落盘时写的是
        ``ctx.operator.name``（setUp 里那份存的是 ``marcus``）。早期按 ``operator.id`` 筛客户端
        上报，结果一行都匹配不到——账号范围里永远看不到自己的上报。
        """
        from unittest.mock import MagicMock

        op = MagicMock()
        op.id = "op_local123"
        op.name = "marcus"  # 上报落盘时记的就是这个
        op.username = "marcus"
        self.ops.store.get_operator.return_value = op
        self.ops.store.get_operator_by_name.return_value = op

        day = time.strftime("%Y-%m-%d", time.gmtime())
        listed = self.ops.dispatch(
            "log_day_list", {"date": day, "scope": "operator", "user_id": "marcus"}
        )
        rels = [f["rel"] for f in listed["files"]]
        self.assertEqual(rels, ["client/AB23-CD45/logs.jsonl"])
        # 归属解析成用户名，不是 op_ 主键。
        self.assertEqual(listed["files"][0]["owner"], "marcus")

    def test_download_missing_becomes_node_ops_error(self):
        from awb_common.node_ops import NodeOpsError

        day = time.strftime("%Y-%m-%d", time.gmtime())
        with self.assertRaises(NodeOpsError):
            self.ops.dispatch(
                "log_file_download",
                {"date": day, "scope": "client", "user_id": "marcus", "rel": "client/ZZ/zz.jsonl"},
            )


if __name__ == "__main__":
    unittest.main()
