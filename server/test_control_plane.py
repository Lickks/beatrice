from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from awb_server.config import Settings, load_settings
from awb_server.control_plane import ControlPlaneService, LoginError, ValidationError
from awb_server.control_store import AuthenticationError, InMemoryControlStore, SCHEMA_VERSION, hash_secret
from awb_server.main import create_control_plane_app
from awb_server.node_tokens import NodeTokenError, NodeTokenSigner, NodeTokenVerifier


class ControlPlaneServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = InMemoryControlStore()
        self.signer = NodeTokenSigner(Ed25519PrivateKey.generate())
        self.service = ControlPlaneService(
            self.store,
            self.signer,
            control_session_ttl_seconds=3600,
            node_access_ttl_seconds=600,
            node_admin_ttl_seconds=120,
        )

    def test_schema_is_v1(self) -> None:
        self.assertEqual(SCHEMA_VERSION, 1)
        self.assertEqual(self.store.schema_version, 1)

    def test_node_lifecycle_and_credential_rotation(self) -> None:
        created = self.service.create_node(name="node-a", public_url="https://node-a.example/")
        node_id = created["node"]["id"]
        credential = created["credential"]
        self.assertEqual(created["node"]["status"], "offline")
        self.assertEqual(created["warnings"], ["node_offline"])
        self.assertTrue(self.store.authenticate_node_credential(node_id, credential))
        stored = next(iter(self.store.node_credentials.values()))
        self.assertEqual(stored["credential_hash"], hash_secret(credential))
        self.assertNotIn(credential, str(stored))

        registered = self.service.register_node(
            node_id=node_id,
            credential=credential,
            server_version="1.2.3",
            metadata={"cpu_percent": 12.5, "running_sessions": 2},
        )
        self.assertEqual(registered["node"]["status"], "online")
        self.assertEqual(registered["node"]["server_version"], "1.2.3")
        self.assertTrue(registered["node_admin_token"])
        self.assertEqual(registered["warnings"], [])

        rotated = self.service.rotate_node_credential(node_id)["credential"]
        self.assertFalse(self.store.authenticate_node_credential(node_id, credential))
        self.assertTrue(self.store.authenticate_node_credential(node_id, rotated))
        heartbeat = self.service.heartbeat_node(
            node_id=node_id, credential=rotated, metadata={"disk_percent": 40}
        )
        self.assertEqual(heartbeat["node"]["metadata"], {"disk_percent": 40})

    def test_assignment_allows_offline_and_maintenance_with_warnings(self) -> None:
        node = self.service.create_node(
            name="maint", public_url="https://maint.example", maintenance=True
        )["node"]
        user = self.service.create_user(
            username="alice", password="password-123", node_id=node["id"]
        )
        self.assertEqual(user["warnings"], ["node_offline", "node_maintenance"])
        login = self.service.password_login(username="alice", password="password-123")
        self.assertEqual(login["warnings"], ["node_offline", "node_maintenance"])
        self.assertEqual(login["node"]["id"], node["id"])
        self.assertEqual(login["node"]["url"], "https://maint.example")
        self.assertEqual(login["node"]["status"], "offline")
        self.assertTrue(login["node"]["maintenance"])

    def test_password_login_refresh_and_logout_rotate_opaque_session(self) -> None:
        node_created = self.service.create_node(name="node-a", public_url="https://node-a.example")
        node_id = node_created["node"]["id"]
        self.service.register_node(node_id=node_id, credential=node_created["credential"])
        user = self.service.create_user(
            username="alice", password="password-123", display_name="Alice", node_id=node_id
        )["user"]

        with self.assertRaises(LoginError):
            self.service.password_login(username="alice", password="wrong-password")
        login = self.service.password_login(username="alice", password="password-123")
        self.assertEqual(login["user"], user)
        self.assertTrue(login["control_token"].startswith("cps_"))
        self.assertTrue(login["node_token"])
        self.assertIn("control_token_expires_at", login)
        self.assertIn("node_token_expires_at", login)
        old_control_token = login["control_token"]

        refreshed = self.service.refresh_node_token(old_control_token)
        self.assertNotEqual(refreshed["control_token"], old_control_token)
        with self.assertRaises(AuthenticationError):
            self.service.refresh_node_token(old_control_token)
        self.assertTrue(self.service.logout(refreshed["control_token"])["logged_out"])
        with self.assertRaises(AuthenticationError):
            self.service.refresh_node_token(refreshed["control_token"])

    def test_assignment_revision_changes_only_when_node_changes(self) -> None:
        node_a = self.service.create_node(name="node-a", public_url="https://a.example")["node"]
        node_b = self.service.create_node(name="node-b", public_url="https://b.example")["node"]
        user = self.service.create_user(username="alice", password="password-123")["user"]
        first = self.service.assign_user(user["id"], node_a["id"])["assignment"]
        same = self.service.assign_user(user["id"], node_a["id"])["assignment"]
        changed = self.service.assign_user(user["id"], node_b["id"])["assignment"]
        self.assertEqual(first["revision"], 1)
        self.assertEqual(same["revision"], 1)
        self.assertEqual(changed["revision"], 2)
        login = self.service.password_login(username="alice", password="password-123")
        self.assertEqual(login["node"]["assignment_revision"], 2)
        claims = NodeTokenVerifier.from_pem(self.signer.public_key_pem).verify_access_token(
            login["node_token"], node_id=node_b["id"]
        )
        self.assertEqual(claims["assignment_revision"], 2)

    def test_bootstrap_node_is_idempotent_and_rejects_identity_mismatch(self) -> None:
        first = self.service.bootstrap_node(
            node_id="node-dev-01",
            name="dev-node",
            public_url="http://node:8788",
            credential="fixed-dev-secret",
        )
        second = self.service.bootstrap_node(
            node_id="node-dev-01",
            name="dev-node",
            public_url="http://node:8788",
            credential="fixed-dev-secret",
        )
        self.assertTrue(first["created"])
        self.assertFalse(second["created"])
        self.assertEqual(first["node"]["id"], "node-dev-01")
        self.assertEqual(second["node"]["id"], "node-dev-01")
        for conflicting in (
            {"node_id": "node-dev-02", "name": "dev-node", "credential": "fixed-dev-secret"},
            {"node_id": "node-dev-01", "name": "other-name", "credential": "fixed-dev-secret"},
            {"node_id": "node-dev-01", "name": "dev-node", "credential": "different-secret"},
        ):
            with self.subTest(conflicting=conflicting), self.assertRaises(Exception):
                self.service.bootstrap_node(
                    public_url="http://node:8788",
                    **conflicting,
                )

    def test_unassigned_user_cannot_login(self) -> None:
        self.service.create_user(username="alice", password="password-123")
        with self.assertRaises(LoginError):
            self.service.password_login(username="alice", password="password-123")

    def test_validation_rejects_capacity_and_bad_role_concepts(self) -> None:
        with self.assertRaises(TypeError):
            self.service.create_node(  # type: ignore[call-arg]
                name="node-a", public_url="https://node-a.example", capacity=10
            )
        with self.assertRaises(ValidationError):
            self.service.create_node(name="node-a", public_url="file:///tmp/node")


class NodeTokenTests(unittest.TestCase):
    def setUp(self) -> None:
        self.signer = NodeTokenSigner(Ed25519PrivateKey.generate())
        self.verifier = NodeTokenVerifier.from_pem(
            self.signer.public_key_pem, clock_skew_seconds=0
        )

    def test_access_and_admin_tokens_have_distinct_audiences(self) -> None:
        access, expires_at = self.signer.issue_access_token(
            user_id="user-1",
            node_id="node-1",
            assignment_revision=3,
            ttl_seconds=60,
            now=100,
        )
        claims = self.verifier.verify_access_token(access, node_id="node-1", now=120)
        self.assertEqual(claims["sub"], "user-1")
        self.assertEqual(claims["node_id"], "node-1")
        self.assertEqual(claims["assignment_revision"], 3)
        self.assertEqual(expires_at, 160)
        with self.assertRaises(NodeTokenError):
            self.verifier.verify_admin_token(access, node_id="node-1", now=120)
        with self.assertRaises(NodeTokenError):
            self.verifier.verify_access_token(access, node_id="node-2", now=120)

        admin, _ = self.signer.issue_admin_token(
            node_id="node-1", ttl_seconds=60, now=100
        )
        admin_claims = self.verifier.verify_admin_token(admin, node_id="node-1", now=120)
        self.assertEqual(admin_claims["sub"], "control-plane")

    def test_tampered_and_expired_tokens_are_rejected(self) -> None:
        token, _ = self.signer.issue_access_token(
            user_id="user-1",
            node_id="node-1",
            assignment_revision=1,
            ttl_seconds=10,
            now=100,
        )
        parts = token.split(".")
        tampered = f"{parts[0]}.{parts[1][:-1]}A.{parts[2]}"
        with self.assertRaises(NodeTokenError):
            self.verifier.verify_access_token(tampered, node_id="node-1", now=105)
        with self.assertRaises(NodeTokenError):
            self.verifier.verify_access_token(token, node_id="node-1", now=110)


class ControlPlaneHttpContractTests(unittest.TestCase):
    def test_admin_create_and_username_login_contract(self) -> None:
        store = InMemoryControlStore()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_server.control_store.ControlStore",
            return_value=store,
        ):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            headers = {"Authorization": "Bearer admin-test"}
            whoami = client.post(
                "/rpc",
                headers=headers,
                json={"method": "whoami", "params": {}},
            )
            self.assertEqual(whoami.status_code, 200)
            self.assertEqual(whoami.json()["result"], {"kind": "admin", "role": "admin"})
            denied = client.post(
                "/rpc",
                headers={"Authorization": "Bearer wrong-token"},
                json={"method": "whoami", "params": {}},
            )
            self.assertEqual(denied.status_code, 401)
            node = client.post(
                "/rpc",
                headers=headers,
                json={
                    "method": "admin_node_create",
                    "params": {"name": "node-a", "public_url": "https://node-a.example"},
                },
            )
            self.assertEqual(node.status_code, 200)
            node_result = node.json()["result"]
            node_id = node_result["node"]["id"]
            self.assertTrue(node_result["credential"])

            created = client.post(
                "/rpc",
                headers=headers,
                json={
                    "method": "admin_operator_create",
                    "params": {
                        "username": "alice",
                        "password": "password-123",
                        "node_id": node_id,
                    },
                },
            )
            self.assertEqual(created.status_code, 200)
            self.assertEqual(created.json()["result"]["operator"]["username"], "alice")

            login = client.post(
                "/auth/login",
                json={"username": "alice", "password": "password-123"},
            )
            self.assertEqual(login.status_code, 200)
            result = login.json()["result"]
            self.assertEqual(result["user"]["username"], "alice")
            self.assertEqual(result["node"]["id"], node_id)
            self.assertTrue(result["control_token"])
            self.assertTrue(result["node_token"])

    def test_admin_remote_node_and_operator_proxy_contract(self) -> None:
        import base64
        import json

        class NodeResponse:
            def __init__(self, payload: dict) -> None:
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def read(self) -> bytes:
                return json.dumps(self.payload).encode("utf-8")

        store = InMemoryControlStore()
        requests: list[dict] = []

        def urlopen(request, timeout=0):
            body = json.loads(request.data)
            token = request.get_header("Authorization").split(" ", 1)[1]
            claims_part = token.split(".")[1]
            claims = json.loads(base64.urlsafe_b64decode(claims_part + "=" * (-len(claims_part) % 4)))
            requests.append({"body": body, "claims": claims, "timeout": timeout})
            return NodeResponse({"result": {"method": body["method"], "params": body["params"]}})

        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_server.control_store.ControlStore", return_value=store
        ), patch("awb_server.main.urllib.request.urlopen", side_effect=urlopen):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
                node_admin_token_ttl_sec=3600,
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            created_node = service.create_node(name="node-a", public_url="https://node-a.example")
            node_id = created_node["node"]["id"]
            user = service.create_user(
                username="alice", password="password-123", node_id=node_id
            )["user"]
            headers = {"Authorization": "Bearer admin-test"}

            node_methods = {
                "admin_node_settings_get": ("settings_get", {}),
                "admin_node_settings_patch": ("settings_patch", {"rate_limit_max": 50}),
                "admin_node_model_catalog_refresh": ("model_catalog_refresh", {}),
                "admin_node_model_connection_test": ("model_connection_test", {"model_id": "model-a"}),
                "admin_node_model_override_set": ("model_override_set", {"model_id": "model-a", "context_window": 100000}),
                "admin_node_model_override_delete": ("model_override_delete", {"model_id": "model-a"}),
                "admin_node_claude_credential_status": ("claude_credential_status", {}),
                "admin_node_claude_credential_sync": ("claude_credential_sync", {}),
                "admin_node_claude_credential_verify": ("claude_credential_verify", {}),
                "admin_node_claude_credential_clear": ("claude_credential_clear", {}),
                "admin_node_session_list": ("session_list", {"user_id": user["id"]}),
                "admin_node_process_list": ("process_list", {"user_id": user["id"]}),
                "admin_node_resource_snapshot": ("resource_snapshot", {"refresh": True}),
            }
            for rpc_method, (node_method, params) in node_methods.items():
                with self.subTest(rpc_method=rpc_method):
                    response = client.post(
                        "/rpc",
                        headers=headers,
                        json={"method": rpc_method, "params": {"node_id": node_id, **params}},
                    )
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(response.json()["result"]["method"], node_method)

            operator_methods = {
                "admin_operator_node_detail": ("user_detail", {}),
                "admin_operator_node_workspace_list": ("user_workspace_list", {}),
                "admin_operator_node_workspace_create": ("user_workspace_create", {"name": "docs"}),
                "admin_operator_node_quota_set": ("user_quota_set", {"workspace_quota_bytes": 0}),
                "admin_operator_node_isolation_set": ("user_isolation_set", {"unix_uid": 12001}),
                "admin_operator_node_doctor": ("user_doctor", {}),
                "admin_operator_node_provision": ("user_provision", {}),
                "admin_operator_node_runtime_stop": ("user_runtime_stop", {}),
                "admin_operator_node_session_list": ("session_list", {}),
                "admin_operator_node_process_list": ("process_list", {}),
            }
            for rpc_method, (node_method, extra) in operator_methods.items():
                with self.subTest(rpc_method=rpc_method):
                    response = client.post(
                        "/rpc",
                        headers=headers,
                        json={"method": rpc_method, "params": {"id": user["id"], **extra}},
                    )
                    self.assertEqual(response.status_code, 200, response.text)
                    result = response.json()["result"]
                    self.assertEqual(result["method"], node_method)
                    self.assertEqual(result["params"]["user_id"], user["id"])
                    if rpc_method == "admin_operator_node_workspace_create":
                        self.assertEqual(result["params"]["name"], "docs")

            for sent in requests:
                self.assertEqual(sent["claims"]["aud"], "node-admin")
                self.assertEqual(sent["claims"]["node_id"], node_id)
                self.assertLessEqual(sent["claims"]["exp"] - sent["claims"]["iat"], 300)

            before = len(requests)
            rejected = client.post(
                "/rpc",
                headers=headers,
                json={
                    "method": "admin_node_claude_credential_sync",
                    "params": {"node_id": node_id, "accessToken": "must-not-cross"},
                },
            )
            self.assertEqual(rejected.status_code, 400, rejected.text)
            self.assertEqual(len(requests), before)

    def test_admin_node_list_flattens_resource_snapshot(self) -> None:
        store = InMemoryControlStore()
        with tempfile.TemporaryDirectory() as tmp, patch(
            "awb_server.control_store.ControlStore",
            return_value=store,
        ):
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp) / "signing.key",
            )
            client = TestClient(create_control_plane_app(settings))
            service = client.app.state.control_plane
            created = service.create_node(name="node-a", public_url="https://node-a.example")
            node_id = created["node"]["id"]
            service.heartbeat_node(
                node_id=node_id,
                credential=created["credential"],
                metadata={
                    "resources": {
                        "cached_at": "2026-08-18T00:00:00Z",
                        "system": {
                            "cpu": {"usage_percent": 12.5},
                            "memory": {"used_bytes": 40, "total_bytes": 100},
                            "disk": {"used_bytes": 25, "total_bytes": 100},
                        },
                        "operators": [{"process_count": 3}],
                    },
                    "live_sessions": [{"id": "session-1"}],
                },
            )
            response = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={"method": "admin_node_list", "params": {}},
            )
            resource = response.json()["result"]["nodes"][0]["resource"]
            self.assertEqual(resource["cpu_percent"], 12.5)
            self.assertEqual(resource["memory_percent"], 40.0)
            self.assertEqual(resource["disk_percent"], 25.0)
            self.assertEqual(resource["active_sessions"], 1)
            self.assertEqual(resource["process_count"], 3)


class ControlPlaneConfigTests(unittest.TestCase):
    def test_control_plane_defaults_and_environment(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env = {
                "AWB_DATA_DIR": tmp,
                "AWB_ROLE": "control-plane",
                "AWB_CONTROL_MYSQL_DATABASE": "cp_test",
                "AWB_NODE_ACCESS_TOKEN_TTL_SEC": "123",
            }
            with patch.dict(os.environ, env, clear=False):
                settings = load_settings()
            self.assertEqual(settings.role, "control-plane")
            self.assertEqual(settings.control_mysql_config().database, "cp_test")
            self.assertEqual(settings.node_access_token_ttl_sec, 123)
            self.assertEqual(
                settings.control_signing_key_path,
                Path(tmp).resolve() / "control-plane" / "ed25519-private.pem",
            )

    def test_execution_node_requires_identity_and_trust_root(self) -> None:
        with patch.dict(os.environ, {"AWB_ROLE": "execution-node"}, clear=True):
            with self.assertRaisesRegex(ValueError, "AWB_NODE_ID"):
                load_settings()

    def test_role_is_strict(self) -> None:
        with patch.dict(os.environ, {"AWB_ROLE": "standalone"}, clear=False):
            with self.assertRaises(ValueError):
                load_settings()


if __name__ == "__main__":
    unittest.main()
