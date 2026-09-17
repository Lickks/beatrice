from __future__ import annotations

import asyncio
import os
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import HTTPException

from awb_common.auth import authenticate
from awb_node.app import _engine_readiness, _execution_node_readiness
from awb_cp.app import _control_plane_readiness, normalize_role, route_available
from awb_node.agent import NodeAgent
from awb_common.node_tokens import NodeTokenSigner, NodeTokenVerifier
from awb_common.store.types import Operator


class ReadinessTests(unittest.TestCase):
    class Store:
        def __init__(self, result=True) -> None:
            self.result = result

        def ping(self):
            if isinstance(self.result, Exception):
                raise self.result
            return self.result

    def test_control_plane_readiness_checks_database_and_keys(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            private_key = Path(tmp) / "private.key"
            public_key = Path(tmp) / "public.key"
            private_key.write_text("private", encoding="utf-8")
            public_key.write_text("public", encoding="utf-8")
            ready, dependencies = _control_plane_readiness(
                self.Store(), private_key, public_key
            )
            self.assertTrue(ready)
            self.assertTrue(all(dependencies.values()))

            ready, dependencies = _control_plane_readiness(
                self.Store(RuntimeError("database unavailable")),
                private_key,
                public_key,
            )
            self.assertFalse(ready)
            self.assertFalse(dependencies["database"])

    def test_execution_readiness_requires_local_dependencies_not_registration(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "cc-mgr.mjs"
            bundle.write_text("bundle", encoding="utf-8")
            settings = SimpleNamespace(
                node_id="node-1",
                node_name="worker-a",
                node_public_url="https://worker.example",
                node_management_url="http://worker:8788",
                cc_mgr_enabled=True,
                cc_mgr_bundle=bundle,
            )
            agent = SimpleNamespace(_task=None, last_response=None)
            with patch.dict(os.environ, {"AWB_CLAUDE_BIN": "claude-test"}), patch(
                "awb_node.app.shutil.which", return_value="/bin/claude-test"
            ):
                ready, dependencies = _execution_node_readiness(
                    settings, self.Store(), object(), agent
                )
            self.assertTrue(ready)
            self.assertEqual(
                dependencies["node_agent"], {"started": False, "registered": False}
            )

            with patch.dict(os.environ, {"AWB_CLAUDE_BIN": "claude-test"}), patch(
                "awb_node.app.shutil.which", return_value=None
            ):
                ready, dependencies = _execution_node_readiness(
                    settings, self.Store(), object(), agent
                )
            self.assertFalse(ready)
            self.assertFalse(dependencies["claude_binary"])

    def test_engine_readiness_reports_each_engine_separately(self) -> None:
        """控制面靠心跳的 engines 分辨哪台节点能起 codex —— 两个引擎各判各的。"""
        with tempfile.TemporaryDirectory() as td:
            bundle = Path(td) / "cc-mgr.mjs"
            bundle.write_text("x", encoding="utf-8")
            settings = SimpleNamespace(cc_mgr_enabled=True, cc_mgr_bundle=bundle)
            codex = Path(td) / "codex"
            codex.write_text("x", encoding="utf-8")

            # 两个引擎都装齐
            with patch.dict(
                os.environ,
                {"AWB_CLAUDE_BIN": "claude-test", "AWB_CODEX_BIN": str(codex)},
            ), patch("awb_node.app.shutil.which", return_value="/bin/claude-test"):
                engines = _engine_readiness(settings)
            self.assertEqual(
                engines,
                {
                    "claude-code": {"ready": True, "missing": []},
                    "codex": {"ready": True, "missing": []},
                },
            )

            # 只缺 codex：Claude 仍然就绪，codex 明确报缺哪一项
            with patch.dict(
                os.environ,
                {"AWB_CLAUDE_BIN": "claude-test", "AWB_CODEX_BIN": str(Path(td) / "nope")},
            ), patch("awb_node.app.shutil.which", return_value=None):
                engines = _engine_readiness(settings)
            self.assertTrue(engines["claude-code"]["ready"] is False)
            self.assertEqual(engines["claude-code"]["missing"], ["claude_binary"])
            self.assertFalse(engines["codex"]["ready"])
            self.assertEqual(engines["codex"]["missing"], ["codex_binary"])


class RoleRoutingTests(unittest.TestCase):
    def test_role_normalization_is_strict(self) -> None:
        self.assertEqual(normalize_role("control-plane"), "control-plane")
        self.assertEqual(normalize_role("execution-node"), "execution-node")
        with self.assertRaises(ValueError):
            normalize_role("standalone")

    def test_role_routes_are_mutually_exclusive(self) -> None:
        self.assertTrue(route_available("control-plane", "/auth/login"))
        self.assertTrue(route_available("control-plane", "/admin"))
        self.assertTrue(route_available("control-plane", "/client-updates/manifest-win32.json"))
        self.assertFalse(route_available("control-plane", "/fs/watch"))
        self.assertFalse(route_available("control-plane", "/fs/download"))
        self.assertFalse(route_available("control-plane", "/cc-mgr"))
        self.assertFalse(route_available("control-plane", "/ssh-term"))
        self.assertFalse(route_available("control-plane", "/internal/admin/node/status"))
        self.assertFalse(route_available("control-plane", "/events"))
        self.assertFalse(route_available("control-plane", "/stream"))

        self.assertTrue(route_available("execution-node", "/rpc"))
        self.assertTrue(route_available("execution-node", "/fs/watch"))
        self.assertTrue(route_available("execution-node", "/ssh-term"))
        self.assertTrue(route_available("execution-node", "/fs/download"))
        self.assertTrue(route_available("execution-node", "/internal/admin/node/status"))
        self.assertFalse(route_available("execution-node", "/events"))
        self.assertFalse(route_available("execution-node", "/stream"))
        self.assertFalse(route_available("execution-node", "/auth/login"))
        self.assertFalse(route_available("execution-node", "/admin"))
        self.assertFalse(route_available("execution-node", "/client-updates/files/a.zip"))


class FakeStore:
    def __init__(self) -> None:
        self.operator = Operator("local-id", "user-1", "Alice", "/tmp/alice", "now")

    def get_operator(self, value: str):
        return self.operator if value == self.operator.id else None

    def get_operator_by_name(self, value: str):
        return self.operator if value == self.operator.name else None


class ExecutionAuthTests(unittest.TestCase):
    def test_node_access_token_resolves_user_projection(self) -> None:
        signer = NodeTokenSigner(Ed25519PrivateKey.generate())
        verifier = NodeTokenVerifier.from_pem(signer.public_key_pem, clock_skew_seconds=0)
        access, _ = signer.issue_access_token(
            user_id="user-1",
            node_id="node-1",
            assignment_revision=1,
            ttl_seconds=60,
        )
        store = FakeStore()
        ctx = authenticate(
            store,
            "local-admin",
            f"Bearer {access}",
            allow_admin=False,
            node_id="node-1",
            node_token_verifier=verifier,
            projection_revision=lambda user_id: 1,
            projection_epoch=lambda user_id: 1,
        )
        self.assertEqual(ctx.kind, "operator")
        self.assertEqual(ctx.operator.name, "user-1")
        with self.assertRaises(Exception):
            authenticate(
                store,
                "",
                f"Bearer {access}",
                allow_admin=False,
                node_id="node-1",
                node_token_verifier=verifier,
                projection_revision=lambda user_id: 2,
                projection_epoch=lambda user_id: 1,
            )

    def test_session_epoch_revocation_is_distinct_from_assignment_stale(self) -> None:
        """登出/改密码（epoch 变了）与迁移（revision 变了）必须是两个错误码。

        客户端按码分流：迁移要自动换票续上，撤销只能要求重新登录。合成一个码，
        已登出的客户端就会被一直挂在换票重试上。
        """
        signer = NodeTokenSigner(Ed25519PrivateKey.generate())
        verifier = NodeTokenVerifier.from_pem(signer.public_key_pem, clock_skew_seconds=0)
        access, _ = signer.issue_access_token(
            user_id="user-1",
            node_id="node-1",
            assignment_revision=1,
            session_epoch=3,
            ttl_seconds=60,
        )

        def _code(**kwargs):
            with self.assertRaises(HTTPException) as caught:
                authenticate(
                    FakeStore(),
                    "",
                    f"Bearer {access}",
                    allow_admin=False,
                    node_id="node-1",
                    node_token_verifier=verifier,
                    **kwargs,
                )
            return caught.exception.detail["code"]

        # 两项都对得上 —— 放行。
        ctx = authenticate(
            FakeStore(),
            "",
            f"Bearer {access}",
            allow_admin=False,
            node_id="node-1",
            node_token_verifier=verifier,
            projection_revision=lambda user_id: 1,
            projection_epoch=lambda user_id: 3,
        )
        self.assertEqual(ctx.kind, "operator")
        # 撤销：epoch 被推进过。
        self.assertEqual(
            _code(projection_revision=lambda user_id: 1, projection_epoch=lambda user_id: 4),
            "auth_session_revoked",
        )
        # 本节点没有此人的投影（None）也按撤销处理 —— fail-closed。
        self.assertEqual(
            _code(projection_revision=lambda user_id: 1, projection_epoch=lambda user_id: None),
            "auth_session_revoked",
        )
        # 迁移：revision 变了，仍报「归属变了」而不是「被撤销」。
        self.assertEqual(
            _code(projection_revision=lambda user_id: 2, projection_epoch=lambda user_id: 3),
            "auth_assignment_stale",
        )

    def test_admin_audience_and_local_admin_are_not_user_tokens(self) -> None:
        signer = NodeTokenSigner(Ed25519PrivateKey.generate())
        verifier = NodeTokenVerifier.from_pem(signer.public_key_pem, clock_skew_seconds=0)
        admin, _ = signer.issue_admin_token(node_id="node-1", ttl_seconds=60)
        for token in (admin, "local-admin"):
            with self.subTest(token=token[:12]):
                with self.assertRaises(Exception):
                    authenticate(
                        FakeStore(),
                        "local-admin",
                        f"Bearer {token}",
                        allow_admin=False,
                        node_id="node-1",
                        node_token_verifier=verifier,
                    )


class NodeAgentTests(unittest.IsolatedAsyncioTestCase):
    async def test_register_then_heartbeat_reports_node_state(self) -> None:
        calls: list[tuple[str, dict, str]] = []
        projections: list[dict] = []

        def transport(url: str, payload: dict, credential: str) -> dict:
            calls.append((url, payload, credential))
            return {
                "result": {
                    "user_projections": [
                        {
                            "user_id": "user-1",
                            "username": "alice",
                            "display_name": "Alice",
                            "active": True,
                            "assignment_revision": 2,
                        }
                    ]
                }
            }

        settings = SimpleNamespace(
            node_id="node-1",
            node_name="worker-a",
            node_public_url="https://worker.example",
            node_management_url="http://worker:8788",
            control_plane_url="https://control.example",
            node_credential="credential-1",
            node_heartbeat_interval_sec=3600,
        )
        agent = NodeAgent(
            settings,
            snapshot=lambda: {"system": {"cpu": {"usage_percent": 10}}},
            subscription_status=lambda: {"ready": True},
            engine_status=lambda: {"claude-code": {"ready": True, "missing": []}},
            live_sessions=lambda: [{"id": "sess-1", "status": "running"}],
            projection_upsert=lambda projection: projections.append(projection),
            transport=transport,
        )
        await agent.register_once()
        await agent.heartbeat_once()

        self.assertEqual([call[0] for call in calls], [
            "https://control.example/node/register",
            "https://control.example/node/heartbeat",
        ])
        self.assertEqual(calls[0][1]["node_id"], "node-1")
        self.assertEqual(calls[0][1]["management_url"], "http://worker:8788")
        self.assertEqual(calls[1][1]["subscription"], {"ready": True})
        # 心跳必须带每个引擎的就绪状态，否则控制面只看得到 Claude 的凭证。
        self.assertEqual(
            calls[1][1]["engines"], {"claude-code": {"ready": True, "missing": []}}
        )
        self.assertEqual(calls[1][1]["live_sessions"][0]["id"], "sess-1")
        self.assertEqual(calls[1][2], "credential-1")
        self.assertEqual(len(projections), 2)
        self.assertEqual(projections[0]["assignment_revision"], 2)

    async def test_projection_reconcile_receives_complete_active_set(self) -> None:
        reconciled: list[set[str]] = []
        settings = SimpleNamespace(
            node_id="node-1",
            node_name="worker-a",
            node_public_url="https://worker.example",
            node_management_url="http://worker:8788",
            control_plane_url="https://control.example",
            node_credential="credential-1",
            node_heartbeat_interval_sec=3600,
        )
        agent = NodeAgent(
            settings,
            snapshot=lambda: {},
            subscription_status=lambda: {},
            engine_status=lambda: {},
            live_sessions=lambda: [],
            projection_upsert=lambda projection: None,
            projection_reconcile=lambda active: reconciled.append(active),
            transport=lambda url, payload, credential: {
                "result": {
                    "user_projections": [
                        {"user_id": "user-a", "assignment_revision": 1},
                        {"user_id": "user-b", "assignment_revision": 2},
                    ]
                }
            },
        )
        await agent.heartbeat_once()
        self.assertEqual(reconciled, [{"user-a", "user-b"}])

    async def test_projection_upsert_failure_does_not_block_later_users(self) -> None:
        seen: list[str] = []
        reconciled: list[set[str]] = []

        def upsert(projection: dict) -> None:
            user_id = str(projection.get("user_id") or "")
            seen.append(user_id)
            if user_id == "user-a":
                raise RuntimeError("archived boom")

        settings = SimpleNamespace(
            node_id="node-1",
            node_name="worker-a",
            node_public_url="https://worker.example",
            node_management_url="http://worker:8788",
            control_plane_url="https://control.example",
            node_credential="credential-1",
            node_heartbeat_interval_sec=3600,
        )
        agent = NodeAgent(
            settings,
            snapshot=lambda: {},
            subscription_status=lambda: {},
            engine_status=lambda: {},
            live_sessions=lambda: [],
            projection_upsert=upsert,
            projection_reconcile=lambda active: reconciled.append(active),
            transport=lambda url, payload, credential: {
                "result": {
                    "user_projections": [
                        {"user_id": "user-a", "assignment_revision": 1},
                        {"user_id": "user-b", "assignment_revision": 2},
                    ]
                }
            },
        )
        await agent.heartbeat_once()
        self.assertEqual(seen, ["user-a", "user-b"])
        self.assertEqual(reconciled, [{"user-a", "user-b"}])

    async def test_heartbeat_collection_does_not_stall_the_event_loop(self) -> None:
        """采集必须在线程里做。

        节点上所有 WebSocket 与心跳共用一个事件循环，采集又是同步重活（逐 operator
        扫 /proc、walk 工作区、探询 daemon）。直接在循环上调，就是每 15 秒把所有
        流式输出卡住一次。这条用一个持续打点的协程当探针：采集期间它必须照常被调度。
        """
        collect_sec = 0.3
        settings = SimpleNamespace(
            node_id="node-1",
            node_name="worker-a",
            node_public_url="https://worker.example",
            node_management_url="http://worker:8788",
            control_plane_url="https://control.example",
            node_credential="credential-1",
            node_heartbeat_interval_sec=3600,
        )

        def slow_snapshot() -> dict:
            time.sleep(collect_sec)  # 同步阻塞，模拟 /proc 扫描 + os.walk
            return {"system": {}}

        agent = NodeAgent(
            settings,
            snapshot=slow_snapshot,
            subscription_status=lambda: {},
            engine_status=lambda: {},
            live_sessions=lambda: [],
            transport=lambda url, payload, credential: {},
        )

        ticking = True
        gaps: list[float] = []

        async def ticker() -> None:
            last = time.monotonic()
            while ticking:
                await asyncio.sleep(0.01)
                now = time.monotonic()
                gaps.append(now - last)
                last = now

        probe = asyncio.create_task(ticker())
        await asyncio.sleep(0.05)  # 让探针先跑起来，拿到基线
        await agent.heartbeat_once()
        ticking = False
        await probe

        # 采集期间探针照常被调度：最长一次空档远小于采集耗时。
        self.assertLess(
            max(gaps),
            collect_sec / 2,
            f"事件循环被心跳采集卡住了 {max(gaps):.3f}s（采集耗时 {collect_sec}s）",
        )


if __name__ == "__main__":
    unittest.main()
