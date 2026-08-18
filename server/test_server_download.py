from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient

from awb_server.config import load_settings
from awb_server.main import create_app
from awb_server.node_ops import NodeOpsError, UserProjectionStore
from awb_server.node_tokens import NodeTokenSigner
from awb_server.store import Operator
from awb_server.test_mysql_util import settings_for_test


class SettingsBoolTests(unittest.TestCase):
    def test_rate_limit_enabled_defaults_true(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertTrue(load_settings().rate_limit_enabled)

    def test_rate_limit_enabled_parses_env_and_toml(self) -> None:
        for raw in ("0", "false", "NO", "off"):
            with self.subTest(raw=raw), mock.patch.dict(
                os.environ, {"AWB_RATE_LIMIT_ENABLED": raw}, clear=True
            ):
                self.assertFalse(load_settings().rate_limit_enabled)
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / "server.toml"
            config.write_text("[server]\nrate_limit_enabled = false\n", encoding="utf-8")
            with mock.patch.dict(os.environ, {}, clear=True):
                self.assertFalse(load_settings(config).rate_limit_enabled)

    def test_rate_limit_enabled_rejects_invalid_value(self) -> None:
        with mock.patch.dict(
            os.environ, {"AWB_RATE_LIMIT_ENABLED": "sometimes"}, clear=True
        ):
            with self.assertRaisesRegex(ValueError, "must be a boolean"):
                load_settings()


class UserProjectionStoreTests(unittest.TestCase):
    class ProjectionStore:
        def __init__(self, operators_root: Path) -> None:
            self.operators_root = operators_root
            self.operators: dict[str, Operator] = {}
            self.create_calls: list[dict] = []

        def get_operator_by_name(self, name: str) -> Operator | None:
            return self.operators.get(name)

        def create_operator(
            self,
            name: str,
            display_name: str | None = None,
            **options,
        ) -> Operator:
            self.create_calls.append({"name": name, "display_name": display_name, **options})
            root = Path(options["personal_root"])
            root.mkdir(parents=True, exist_ok=True)
            operator = Operator(
                id="op_local",
                name=name,
                display_name=display_name or name,
                personal_root=str(root),
                created_at="2026-08-18T00:00:00+00:00",
                unix_user=options.get("unix_user"),
                home_dir=options.get("home_dir"),
            )
            self.operators[name] = operator
            return operator

        def update_operator(self, operator_id: str, **changes) -> Operator | None:
            operator = next(
                (row for row in self.operators.values() if row.id == operator_id),
                None,
            )
            if operator is not None and "display_name" in changes:
                operator.display_name = changes["display_name"]
            return operator

        def set_operator_lifecycle(self, operator_id: str, lifecycle: str) -> Operator | None:
            operator = next(
                (row for row in self.operators.values() if row.id == operator_id),
                None,
            )
            if operator is not None:
                operator.lifecycle = lifecycle
                operator.active = lifecycle == "active"
            return operator

        def set_operator_active(self, operator_id: str, active: bool) -> Operator | None:
            operator = next(
                (row for row in self.operators.values() if row.id == operator_id),
                None,
            )
            if operator is not None:
                operator.active = active
            return operator

    def test_projection_uses_username_paths_but_keeps_user_id_as_database_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "operators"
            store = self.ProjectionStore(root)
            projections = UserProjectionStore(store, Path(tmp) / "projections.json")

            operator = projections.upsert({
                "user_id": "user_immutable_123",
                "username": "alice",
                "display_name": "Alice",
                "assignment_revision": 1,
            })

            self.assertEqual(operator.name, "user_immutable_123")
            self.assertEqual(operator.personal_root, str((root / "alice").resolve()))
            self.assertEqual(operator.home_dir, str((root / "alice" / "home").resolve()))
            self.assertEqual(operator.unix_user, "awb_alice")
            self.assertEqual(store.create_calls[0]["name"], "user_immutable_123")
            self.assertEqual(
                Path(store.create_calls[0]["personal_root"]),
                (root / "alice").resolve(),
            )

    def test_projection_rejects_username_path_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store = self.ProjectionStore(Path(tmp) / "operators")
            projections = UserProjectionStore(store, Path(tmp) / "projections.json")

            for username in ("../escape", "nested/name", "nested\\name", str(Path(tmp).resolve())):
                with self.subTest(username=username), self.assertRaises(NodeOpsError):
                    projections.upsert({
                        "user_id": "user_immutable_123",
                        "username": username,
                        "assignment_revision": 1,
                    })
            self.assertEqual(store.create_calls, [])


class DownloadTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tempdir = tempfile.TemporaryDirectory(prefix="awb-download-test-")
        settings = settings_for_test(Path(self.tempdir.name), admin_token="admin-test")
        settings.role = "execution-node"
        settings.node_id = "node-test"
        settings.node_credential = "node-local-secret"
        signer = NodeTokenSigner(Ed25519PrivateKey.generate())
        settings.control_signing_public_key = signer.public_key_pem
        self.app = create_app(settings)
        self.store = self.app.state.store
        self.app.state.projections.upsert({"user_id": "alice", "username": "alice", "display_name": "Alice", "assignment_revision": 1})
        self.app.state.projections.upsert({"user_id": "bob", "username": "bob", "display_name": "Bob", "assignment_revision": 1})
        self.alice_token, _ = signer.issue_access_token(
            user_id="alice", node_id="node-test", assignment_revision=1, ttl_seconds=300
        )
        self.bob_token, _ = signer.issue_access_token(
            user_id="bob", node_id="node-test", assignment_revision=1, ttl_seconds=300
        )
        self.node_admin_token, _ = signer.issue_admin_token(node_id="node-test", ttl_seconds=300)
        self.client = TestClient(self.app)
        self.client.__enter__()
        alice_workspace = self._rpc(self.alice_token, "workspace_create", {"name": "proj"})
        bob_workspace = self._rpc(self.bob_token, "workspace_create", {"name": "proj"})
        self.assertEqual(alice_workspace.status_code, 200, alice_workspace.text)
        self.assertEqual(bob_workspace.status_code, 200, bob_workspace.text)

    def tearDown(self) -> None:
        self.client.__exit__(None, None, None)
        self.tempdir.cleanup()

    def _headers(self, token: str) -> dict[str, str]:
        return {"Authorization": f"Bearer {token}"}

    def _rpc(self, token: str, method: str, params: dict | None = None):
        response = self.client.post(
            "/rpc",
            headers=self._headers(token),
            json={"method": method, "params": params or {}},
        )
        self.assertNotEqual(response.status_code, 429, response.text)
        return response

    def _upload(self, token: str, path: str, content: bytes):
        response = self.client.post(
            "/fs/upload",
            headers=self._headers(token),
            data={"workspace": "proj", "path": path},
            files={"file": (Path(path).name, content, "application/octet-stream")},
        )
        self.assertNotEqual(response.status_code, 429, response.text)
        return response

    def _download(self, token: str, path: str):
        return self.client.get(
            "/fs/download",
            headers=self._headers(token),
            params={"workspace": "proj", "path": path},
        )

    def test_execution_node_excludes_global_routes_and_admin_rpc(self) -> None:
        paths = {getattr(route, "path", "") for route in self.app.routes}
        self.assertNotIn("/auth/login", paths)
        self.assertFalse(any(path.startswith("/admin") for path in paths))
        self.assertFalse(any(path.startswith("/client-updates") for path in paths))
        response = self._rpc(self.alice_token, "admin_stats")
        self.assertEqual(response.status_code, 404, response.text)
        self.assertEqual(response.json()["code"], "unknown_method")

    def _internal(self, method: str, params: dict | None = None, token: str | None = None):
        return self.client.post(
            "/internal/admin",
            headers=self._headers(token or self.node_admin_token),
            json={"method": method, "params": params or {}},
        )

    def test_internal_admin_accepts_local_credential_and_node_admin_token(self) -> None:
        local = self.client.get(
            "/internal/admin/credential/status",
            headers=self._headers("node-local-secret"),
        )
        self.assertEqual(local.status_code, 200, local.text)
        self.assertTrue(local.json()["configured"])

        remote = self.client.get(
            "/internal/admin/node/status",
            headers=self._headers(self.node_admin_token),
        )
        self.assertEqual(remote.status_code, 200, remote.text)
        self.assertEqual(remote.json()["node_id"], "node-test")

        rejected = self.client.get(
            "/internal/admin/node/status",
            headers=self._headers("wrong-secret"),
        )
        self.assertEqual(rejected.status_code, 401, rejected.text)

    def test_internal_admin_rejects_unknown_method_with_http_contract(self) -> None:
        response = self._internal("admin_stats")
        self.assertEqual(response.status_code, 404, response.text)
        self.assertEqual(response.json()["code"], "unknown_method")
        self.assertNotIn("result", response.json())

    def test_internal_admin_settings_contract_uses_admin_service_semantics(self) -> None:
        original = self._internal("settings_get").json()["result"]
        secret = "glpat-node-admin-secret"
        patched = self._internal(
            "settings_patch",
            {
                "gitlab_base_url": "https://gitlab.example.com",
                "gitlab_project_path": "group/project",
                "gitlab_token": secret,
                "permission_mode": "ask",
                "rate_limit_max": 123,
                "upload_max_bytes": 64 * 1024 * 1024,
                "workspace_quota_enabled": True,
                "workspace_quota_bytes": 512 * 1024 * 1024,
            },
        )
        self.assertEqual(patched.status_code, 200, patched.text)
        result = patched.json()["result"]
        self.assertEqual(result["gitlab"]["token"], secret)
        self.assertNotEqual(result["gitlab"]["token_fingerprint"], secret)
        self.assertEqual(result["runtime"]["permission_mode"], "ask")
        self.assertEqual(result["rate_limit"]["max"], 123)
        self.assertEqual(result["upload"]["max_bytes"], 64 * 1024 * 1024)
        self.assertTrue(result["workspace"]["quota_enabled"])

        fetched = self._internal("settings_get")
        self.assertEqual(fetched.status_code, 200, fetched.text)
        self.assertEqual(fetched.json()["result"]["gitlab"]["token"], secret)
        rejected = self._internal("settings_patch", {"public_base_url": "https://forbidden.example"})
        self.assertEqual(rejected.status_code, 400, rejected.text)
        self.assertEqual(rejected.json()["code"], "bad_params")

        restore = {
            "gitlab_base_url": original["gitlab"]["base_url"] or "",
            "gitlab_project_path": original["gitlab"]["project_path"] or "",
            "permission_mode": original["runtime"]["permission_mode"],
            "rate_limit_max": original["rate_limit"]["max"],
            "upload_max_bytes": original["upload"]["max_bytes"],
            "workspace_quota_enabled": original["workspace"]["quota_enabled"],
            "workspace_quota_bytes": original["workspace"]["quota_bytes"],
        }
        original_gitlab_token = original["gitlab"].get("token")
        if original_gitlab_token:
            restore["gitlab_token"] = original_gitlab_token
        else:
            restore["clear_gitlab_token"] = True
        restored = self._internal("settings_patch", restore)
        self.assertEqual(restored.status_code, 200, restored.text)

    def test_internal_admin_delegates_full_node_and_user_contract(self) -> None:
        user_id = "alice"
        expected_calls = {
            "model_catalog_refresh": ("model_catalog_refresh", {}, {"catalog": []}),
            "model_connection_test": ("model_connection_test", {"model_id": "model-a"}, {"ok": True}),
            "model_override_set": ("model_override_set", {"model_id": "model-a", "context_window": 100000}, {"ok": True}),
            "model_override_delete": ("model_override_delete", {"model_id": "model-a"}, {"ok": True}),
            "claude_credential_status": ("engine_auth_get", {}, {"ready": True}),
            "claude_credential_sync": ("claude_auth_sync_host", {}, {"ready": True}),
            "claude_credential_verify": ("claude_auth_verify", {}, {"verify": {"ok": True}}),
            "claude_credential_clear": ("claude_auth_clear", {}, {"ready": False}),
            "user_detail": ("get_operator", {"user_id": user_id}, {"name": user_id}),
            "user_workspace_create": ("create_workspace", {"user_id": user_id, "workspace_name": "docs"}, {"name": "docs"}),
            "user_quota_set": ("update_operator", {"user_id": user_id, "workspace_quota_bytes": 0}, {"name": user_id}),
            "user_isolation_set": ("set_operator_isolation", {"user_id": user_id}, {"ok": True}),
            "user_doctor": ("operator_doctor", {"user_id": user_id}, {"ok": True}),
            "user_provision": ("provision_operator", {"user_id": user_id}, {"ok": True}),
        }
        admin = self.app.state.admin
        for method, (service_method, params, service_result) in expected_calls.items():
            with self.subTest(method=method), mock.patch.object(
                admin, service_method, return_value=service_result
            ) as called:
                response = self._internal(method, params)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["result"], service_result)
                self.assertTrue(called.called)
                if method == "user_isolation_set":
                    self.assertNotIn("isolation_mode", called.call_args.kwargs)

        workspaces = self._internal("user_workspace_list", {"user_id": user_id})
        self.assertEqual(workspaces.status_code, 200, workspaces.text)
        self.assertIn("proj", {row["name"] for row in workspaces.json()["result"]["workspaces"]})
        stopped = self._internal("user_runtime_stop", {"user_id": user_id})
        self.assertEqual(stopped.status_code, 200, stopped.text)
        self.assertEqual(stopped.json()["result"]["user_id"], user_id)
        snapshot = self._internal("resource_snapshot", {"refresh": False})
        self.assertEqual(snapshot.status_code, 200, snapshot.text)

        leaked = self._internal("claude_credential_sync", {"accessToken": "must-not-cross-cp"})
        self.assertEqual(leaked.status_code, 400, leaked.text)
        self.assertNotIn("must-not-cross-cp", str(self.app.state.admin.engine_auth_get()))
        removed_setting = self._internal("settings_patch", {"removed_setting": True})
        self.assertEqual(removed_setting.status_code, 400, removed_setting.text)
        removed_user_field = self._internal(
            "user_isolation_set", {"user_id": user_id, "removed_field": True}
        )
        self.assertEqual(removed_user_field.status_code, 400, removed_user_field.text)
        self.assertEqual(removed_user_field.json()["code"], "bad_params")

    def test_user_provision_rebinds_missing_unix_user(self) -> None:
        admin = self.app.state.admin
        missing = {"ok": False, "code": "isolation_unix_user_missing", "error": "missing"}
        success = {"ok": True, "doctor": {"ok": True}}
        rebound = {"ok": True, "unix_user": "awb_alice", "unix_uid": 30003}
        with mock.patch.object(admin, "provision_operator", side_effect=[missing, success]) as provision, mock.patch.object(
            admin, "rebind_operator_unix", return_value=rebound
        ) as rebind:
            response = self._internal("user_provision", {"user_id": "alice"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["result"]["rebound"], rebound)
        self.assertEqual(provision.call_count, 2)
        rebind.assert_called_once()

    def test_session_and_process_lists_filter_by_user_id(self) -> None:
        self._rpc(self.alice_token, "session_create", {"workspace": "proj", "title": "Alice"})
        self._rpc(self.bob_token, "session_create", {"workspace": "proj", "title": "Bob"})
        sessions = self._internal("session_list", {"user_id": "alice"})
        self.assertEqual(sessions.status_code, 200, sessions.text)
        self.assertEqual({row["operator"] for row in sessions.json()["result"]["sessions"]}, {"alice"})

        with mock.patch.object(
            self.app.state.procs,
            "list_alive",
            return_value=[
                {"turn_id": "a", "operator_id": self.store.get_operator_by_name("alice").id},
                {"turn_id": "b", "operator_id": self.store.get_operator_by_name("bob").id},
            ],
        ):
            processes = self._internal("process_list", {"user_id": "alice"})
        self.assertEqual(processes.status_code, 200, processes.text)
        self.assertEqual([row["turn_id"] for row in processes.json()["result"]["processes"]], ["a"])

    def test_disabled_limit_preserves_auth_and_revocation(self) -> None:
        for _ in range(4):
            response = self._rpc(self.alice_token, "whoami")
            self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self._upload(self.alice_token, "many.bin", b"x").status_code, 200)
        for _ in range(3):
            self.assertEqual(self._download(self.alice_token, "many.bin").status_code, 200)
        self.assertEqual(self._download("invalid-token", "many.bin").status_code, 401)
        _, legacy_token = self.store.issue_token("alice", "legacy-test")
        self.assertEqual(self._rpc(legacy_token, "whoami").status_code, 401)
        self.assertEqual(self._download(legacy_token, "many.bin").status_code, 401)

    def test_binary_large_empty_and_safe_disposition(self) -> None:
        cases = {
            "bin/data.bin": bytes(range(256)) * 4,
            "large/payload.bin": os.urandom(2 * 1024 * 1024 + 123),
            "empty.dat": b"",
            "names/report; final-数据.bin": b"named",
        }
        for path, content in cases.items():
            with self.subTest(path=path):
                uploaded = self._upload(self.alice_token, path, content)
                self.assertEqual(uploaded.status_code, 200, uploaded.text)
                downloaded = self._download(self.alice_token, path)
                self.assertEqual(downloaded.status_code, 200, downloaded.text)
                self.assertEqual(downloaded.content, content)
                self.assertEqual(downloaded.headers["content-length"], str(len(content)))
                disposition = downloaded.headers["content-disposition"]
                self.assertTrue(disposition.startswith("attachment; filename="))
                self.assertNotIn("\r", disposition)
                self.assertNotIn("\n", disposition)

    def test_download_rejects_directory_traversal_and_other_workspace(self) -> None:
        self.assertEqual(self._upload(self.alice_token, "private/secret.bin", b"alice").status_code, 200)
        directory = self._download(self.alice_token, "private")
        self.assertEqual(directory.status_code, 400, directory.text)
        self.assertEqual(directory.json()["code"], "fs_not_file")
        for path in ("../outside", "../../bob/workspaces/proj/file", "/etc/passwd"):
            with self.subTest(path=path):
                response = self._download(self.alice_token, path)
                self.assertEqual(response.status_code, 400, response.text)
                self.assertIn(response.json()["code"], {"fs_path_invalid", "fs_path_escape"})
        other = self._download(self.bob_token, "private/secret.bin")
        self.assertEqual(other.status_code, 404, other.text)

    def test_fs_list_returns_entries(self) -> None:
        self.assertEqual(self._upload(self.alice_token, "listed.bin", b"listed").status_code, 200)
        response = self._rpc(
            self.alice_token, "fs_list", {"workspace": "proj", "path": ""}
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertIn("listed.bin", {entry["name"] for entry in response.json()["result"]["entries"]})


if __name__ == "__main__":
    unittest.main()
