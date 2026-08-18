"""Unit tests for runtime-overridable platform settings."""

from __future__ import annotations

import json
import os
import unittest
from unittest.mock import MagicMock, patch

from fastapi import HTTPException

from awb_server import platform_settings as ps
from awb_server.config import Settings
from awb_server.rate_limit import RateLimiter
from awb_server.rpc import RpcRouter
from awb_server.store import AuthContext, Operator


class PlatformSettingsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = MagicMock()
        self.db: dict[str, object] = {}
        self.store.get_platform_setting.side_effect = lambda key: self.db.get(key)
        self.store.set_platform_setting.side_effect = self._set
        self.store.delete_platform_setting.side_effect = self._delete
        self.settings = Settings(public_base_url="http://boot.local:8788")
        self._env_bak = {
            k: os.environ.get(k)
            for k in (
                "ANTHROPIC_BASE_URL",
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_MODEL",
                "AWB_PUBLIC_BASE_URL",
                "AWB_CLAUDE_PERMISSION_MODE",
                "AWB_CC_MGR_MAX_LIVE_SESSIONS",
                "AWB_ISOLATION_MODE",
                "AWB_GITLAB_BASE_URL",
                "AWB_GITLAB_PROJECT_PATH",
                "AWB_GITLAB_TOKEN",
            )
        }
        os.environ["ANTHROPIC_BASE_URL"] = "http://env-gw:3000"
        os.environ["ANTHROPIC_API_KEY"] = "sk-env"
        os.environ["ANTHROPIC_MODEL"] = "env-model"
        os.environ.pop("AWB_PUBLIC_BASE_URL", None)
        os.environ.pop("AWB_GITLAB_BASE_URL", None)
        os.environ.pop("AWB_GITLAB_PROJECT_PATH", None)
        os.environ.pop("AWB_GITLAB_TOKEN", None)
        ps.configure(store=self.store, settings=self.settings)

    def tearDown(self) -> None:
        for k, v in self._env_bak.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        ps.configure(store=None, settings=None)

    def _set(self, key: str, value: object, updated_by: str | None = None) -> None:
        self.db[key] = value

    def _delete(self, key: str) -> bool:
        return self.db.pop(key, None) is not None

    def test_falls_back_to_env_and_settings(self) -> None:
        self.assertEqual(ps.gateway_base(), "http://env-gw:3000")
        self.assertEqual(ps.gateway_api_key(), "sk-env")
        self.assertEqual(ps.gateway_default_model(), "env-model")
        self.assertEqual(ps.public_base_url(), "http://boot.local:8788")

    def test_db_overrides_env(self) -> None:
        ps.apply_patch(
            {
                "public_base_url": "https://awb.example.com",
                "gateway_base_url": "http://10.0.9.221:3000",
                "gateway_api_key": "sk-db-secret",
                "gateway_default_model": "deepseek-v4-flash",
            },
            actor="admin",
        )
        self.assertEqual(ps.public_base_url(), "https://awb.example.com")
        self.assertEqual(ps.gateway_base(), "http://10.0.9.221:3000")
        self.assertEqual(ps.gateway_api_key(), "sk-db-secret")
        self.assertEqual(ps.gateway_default_model(), "deepseek-v4-flash")
        snap = ps.snapshot()
        self.assertEqual(snap["gateway"]["api_key"], "sk-db-secret")
        self.assertTrue(snap["gateway"]["api_key_configured"])
        self.assertEqual(snap["sources"]["public_base_url"], "db")

    def test_empty_key_does_not_wipe(self) -> None:
        ps.apply_patch({"gateway_api_key": "sk-keep"}, actor="admin")
        ps.apply_patch({"gateway_api_key": "   "}, actor="admin")
        self.assertEqual(ps.gateway_api_key(), "sk-keep")

    def test_admin_snapshot_echoes_gitlab_token_and_empty_patch_keeps_it(self) -> None:
        secret = "glpat-admin-only-secret"
        ps.apply_patch(
            {
                "gitlab_base_url": "https://gitlab.example.com",
                "gitlab_project_path": "group/project",
                "gitlab_token": secret,
            },
            actor="admin",
        )

        admin = MagicMock()
        admin.settings = self.settings
        admin.platform_settings_get.side_effect = lambda **_: ps.snapshot()
        router = RpcRouter(self.store, admin=admin)
        result = router.dispatch(AuthContext(kind="admin"), "admin_platform_settings_get", {})

        self.assertEqual(result["gitlab"]["token"], secret)
        self.assertNotEqual(result["gitlab"]["token_fingerprint"], secret)
        self.assertNotIn(secret, json.dumps(result["sources"]))

        ps.apply_patch({"gitlab_token": "   "}, actor="admin")
        self.assertEqual(ps.gitlab_token(), secret)

    def test_operator_cannot_read_admin_snapshot_or_token_from_public_payload(self) -> None:
        secret = "glpat-never-public"
        ps.apply_patch(
            {
                "gitlab_base_url": "https://gitlab.example.com",
                "gitlab_project_path": "group/project",
                "gitlab_token": secret,
            },
            actor="admin",
        )
        operator = Operator(
            id="op-1",
            name="alice",
            display_name="Alice",
            personal_root="/operators/alice",
            created_at="2026-08-18T00:00:00Z",
        )
        admin = MagicMock()
        admin.settings = self.settings
        admin.platform_settings_get.side_effect = lambda **_: ps.snapshot()
        router = RpcRouter(self.store, admin=admin)
        ctx = AuthContext(kind="operator", operator=operator, token_id="token-1")

        with self.assertRaises(HTTPException) as denied:
            router.dispatch(ctx, "admin_platform_settings_get", {})
        self.assertEqual(denied.exception.status_code, 403)
        self.assertEqual(denied.exception.detail["code"], "auth_admin_required")

        public_payload = router.dispatch(ctx, "whoami", {})
        self.assertNotIn(secret, json.dumps(public_payload))
        self.assertNotIn("token", public_payload)

        with patch("awb_server.gitlab_issues._request", return_value=[]) as request:
            issue_payload = router.dispatch(ctx, "issue_list", {})
        self.assertEqual(request.call_args.args[2], secret)
        self.assertNotIn(secret, json.dumps(issue_payload))
        self.assertNotIn("token", issue_payload)

    def test_rejects_bad_url_and_permission(self) -> None:
        with self.assertRaises(ValueError):
            ps.apply_patch({"public_base_url": "not-a-url"}, actor="admin")
        with self.assertRaises(ValueError):
            ps.apply_patch({"permission_mode": "yolo"}, actor="admin")
        with self.assertRaises(ValueError):
            ps.apply_patch({"isolation_default_mode": "root"}, actor="admin")

    def test_upload_max_bytes_default_and_db_override(self) -> None:
        # 默认 500MB
        self.assertEqual(ps.upload_max_bytes(), 500 * 1024 * 1024)
        # DB 覆盖(Web 管理端保存)
        ps.apply_patch({"upload_max_bytes": 200 * 1024 * 1024}, actor="admin")
        self.assertEqual(ps.upload_max_bytes(), 200 * 1024 * 1024)
        snap = ps.snapshot()
        self.assertEqual(snap["upload"]["max_bytes"], 200 * 1024 * 1024)
        self.assertEqual(snap["sources"]["upload_max_bytes"], "db")
        # 越界拒绝
        with self.assertRaises(ValueError):
            ps.apply_patch({"upload_max_bytes": 0}, actor="admin")
        with self.assertRaises(ValueError):
            ps.apply_patch({"upload_max_bytes": 20 * 1024 * 1024 * 1024}, actor="admin")
        # apply_to_environ 下发
        ps.apply_to_environ()
        self.assertEqual(
            os.environ.get("AWB_UPLOAD_MAX_BYTES"), str(200 * 1024 * 1024)
        )

    def test_apply_live_updates_limiter_and_admin(self) -> None:
        limiter = RateLimiter(max_calls=10, window_sec=5)
        admin = MagicMock()
        ps.apply_patch(
            {
                "rate_limit_max": 40,
                "rate_limit_window_sec": 20,
                "public_base_url": "https://live.example",
                "isolation_default_mode": "os_user_sandbox",
            },
            actor="admin",
        )
        ps.apply_live(settings=self.settings, limiter=limiter, admin=admin)
        self.assertEqual(limiter.max_calls, 40)
        self.assertEqual(limiter.window_sec, 20.0)
        self.assertEqual(self.settings.public_base_url, "https://live.example")
        self.assertEqual(self.settings.isolation_default_mode, "os_user_sandbox")
        self.assertEqual(admin.public_base_url, "https://live.example")

    def test_apply_to_environ_writes_resolved_values(self) -> None:
        ps.apply_patch(
            {
                "gateway_base_url": "http://gw.internal:3000",
                "gateway_default_model": "deepseek-v4-flash",
                "permission_mode": "ask",
                "ccmgr_max_live_sessions": 3,
            },
            actor="admin",
        )
        ps.apply_to_environ()
        self.assertEqual(os.environ["ANTHROPIC_BASE_URL"], "http://gw.internal:3000")
        self.assertEqual(os.environ["ANTHROPIC_MODEL"], "deepseek-v4-flash")
        self.assertEqual(os.environ["AWB_CLAUDE_PERMISSION_MODE"], "ask")
        self.assertEqual(os.environ["CC_MGR_MAX_LIVE_SESSIONS"], "3")


if __name__ == "__main__":
    unittest.main()
