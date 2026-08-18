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
from awb_server.node_tokens import NodeTokenSigner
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
        self.app.state.projections.upsert({"user_id": "alice", "display_name": "Alice", "assignment_revision": 1})
        self.app.state.projections.upsert({"user_id": "bob", "display_name": "Bob", "assignment_revision": 1})
        self.alice_token, _ = signer.issue_access_token(
            user_id="alice", node_id="node-test", assignment_revision=1, ttl_seconds=300
        )
        self.bob_token, _ = signer.issue_access_token(
            user_id="bob", node_id="node-test", assignment_revision=1, ttl_seconds=300
        )
        self.node_admin_token, _ = signer.issue_admin_token(node_id="node-test", ttl_seconds=300)
        self.client = TestClient(self.app)
        self.client.__enter__()
        self._rpc(self.alice_token, "workspace_create", {"name": "proj"})
        self._rpc(self.bob_token, "workspace_create", {"name": "proj"})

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
