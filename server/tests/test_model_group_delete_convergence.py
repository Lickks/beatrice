"""删模型分组不再逐用户同步推投影，收敛走 heartbeat（性能优化冻结决策 C4）。

判据：删组只改控制面事实并提升 runtime revision；删除时对节点的 HTTP 调用数为
0，账号投影由下一次完整心跳（或节点恢复后的首个心跳）全量收敛。

走的是 ``ControlPlaneService.delete_model_group`` 这个生产实现入口；HTTP 面
（``admin_model_group_delete`` RPC）只是透传 params，另有
``test_control_plane.py::test_model_group_http_contract`` 覆盖。
"""

from __future__ import annotations

import unittest

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from sqlalchemy import create_engine, event
from sqlalchemy.pool import StaticPool

from awb_common.config import Settings
from awb_common.node_tokens import NodeTokenSigner
from awb_cp.control_store import ControlStore
from awb_cp.service import ControlPlaneService


def sqlite_control_store() -> ControlStore:
    """真的 ControlStore，底下的库换成 SQLite 内存库（同 test_control_plane 惯例）。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )

    @event.listens_for(engine, "connect")
    def _enable_foreign_keys(dbapi_connection, _record) -> None:
        dbapi_connection.execute("PRAGMA foreign_keys=ON")

    return ControlStore(engine=engine)


class _RecordingTransport:
    """录制节点管理 RPC 出口。真的删组实现一次都不该碰它。"""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []

    def __call__(self, node_id: str, method: str, params: dict, *, timeout: float = 10):
        self.calls.append((method, params))
        return {"ok": True}


class ModelGroupDeleteConvergenceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = sqlite_control_store()
        self.transport = _RecordingTransport()
        self.service = ControlPlaneService(
            self.store,
            NodeTokenSigner(Ed25519PrivateKey.generate()),
            Settings(),
            node_access_ttl_seconds=600,
            node_admin_ttl_seconds=120,
        )
        node = self.service.create_node(name="node-a", public_url="https://node-a.example")
        self.node_id = node["node"]["id"]
        self.credential = node["credential"]
        self.group_id = self.store.create_model_group(name="轻量")["id"]
        for index in range(2):
            user = self.service.create_user(
                username=f"op{index}", password="password-123", node_id=self.node_id
            )["user"]
            self.store.set_user_model_group(user["id"], self.group_id)

    def test_delete_group_makes_zero_node_calls(self) -> None:
        """删组路径对节点的调用数为 0（旧实现每个挂组用户同步打一次 user_projection_upsert）。"""
        result = self.service.delete_model_group({"group_id": self.group_id})

        self.assertTrue(result["deleted"])
        self.assertEqual(
            self.transport.calls,
            [],
            f"删组不应向节点发任何请求，实际发了: {self.transport.calls}",
        )

    def test_delete_group_raises_runtime_revision(self) -> None:
        """删组提升 runtime revision：分组表变了，心跳据此把新配置带下去。"""
        before = int(self.service.runtime_config()["revision"])

        result = self.service.delete_model_group({"group_id": self.group_id})

        after = self.service.runtime_config()
        self.assertEqual(int(after["revision"]), before + 1)
        self.assertEqual(after["settings"]["model_groups"], {})
        self.assertTrue(result["deleted"])

    def test_next_heartbeat_carries_converged_projection(self) -> None:
        """删组后下一次心跳把「不挂组」的投影全量带给节点——收敛走心跳，不走删组请求。"""
        self.service.delete_model_group({"group_id": self.group_id})

        heartbeat = self.service.heartbeat_node(
            node_id=self.node_id, credential=self.credential, metadata={}
        )
        projections = {row["user_id"]: row for row in heartbeat["user_projections"]}
        self.assertEqual(len(projections), 2)
        for projection in projections.values():
            self.assertIsNone(
                projection["model_group_id"],
                "删组后心跳里的投影必须已回落到不挂组",
            )


if __name__ == "__main__":
    unittest.main()
