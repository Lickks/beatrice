from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

from awb_server.config import Settings, load_settings
from awb_server.main import create_app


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
        settings = Settings(
            data_dir=Path(self.tempdir.name),
            admin_token="admin-test",
            rate_limit_enabled=False,
            rate_limit_max=1,
        )
        self.app = create_app(settings)
        self.store = self.app.state.store
        self.store.create_operator("alice", "Alice")
        self.store.create_operator("bob", "Bob")
        _, self.alice_token = self.store.issue_token("alice", "test")
        _, self.bob_token = self.store.issue_token("bob", "test")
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

    def test_disabled_limit_preserves_auth_and_revocation(self) -> None:
        for _ in range(4):
            response = self._rpc(self.alice_token, "whoami")
            self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self._upload(self.alice_token, "many.bin", b"x").status_code, 200)
        for _ in range(3):
            self.assertEqual(self._download(self.alice_token, "many.bin").status_code, 200)
        self.assertEqual(self._download("invalid-token", "many.bin").status_code, 401)
        self.assertTrue(self.store.revoke_token_by_hash(self.alice_token))
        self.assertEqual(self._rpc(self.alice_token, "whoami").status_code, 401)
        self.assertEqual(self._download(self.alice_token, "many.bin").status_code, 401)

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
