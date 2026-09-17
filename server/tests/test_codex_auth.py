#!/usr/bin/env python3
"""Unit tests for platform engine auth: Codex (engine.codex_auth).

Mirrors test_engine_auth.py's shape for the pieces codex_auth.py actually
implements. Two things are deliberately NOT exercised here because they
require a real bwrap sandbox + root — see test_isolation.py instead:
- the bwrap ro-bind mechanism that actually gates auth.json/config.toml
  (build_bwrap_command's extra_ro_bind_pairs)
- the "root writes, operator reads" fork+setresuid proof

Refresh-endpoint network calls are not mocked deeply here (no real ChatGPT
subscription to validate the wire shape against this round — see 接入方案
§6/#2); what's covered instead is the surrounding logic that must hold
regardless of the exact response shape: backoff bookkeeping, fail-closed
behavior with no refresh token, and the local persistence/round-trip.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.engine import codex_auth, engine_auth  # noqa: E402


def _b64url(payload: dict) -> str:
    raw = json.dumps(payload).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


class CodexAuthOauthShapeTests(unittest.TestCase):
    """_normalize_oauth / _account_id_from_id_token — pure logic, no I/O."""

    def test_requires_access_token(self) -> None:
        with self.assertRaises(ValueError):
            codex_auth._normalize_oauth({"accountId": "acct-1"})

    def test_requires_account_id_or_decodable_id_token(self) -> None:
        with self.assertRaises(ValueError):
            codex_auth._normalize_oauth({"accessToken": "at-1"})

    def test_accepts_direct_account_id_field(self) -> None:
        oauth = codex_auth._normalize_oauth({"accessToken": "at-1", "accountId": "acct-1"})
        self.assertEqual(oauth["accountId"], "acct-1")
        self.assertIsNone(oauth["refreshToken"])

    def test_accepts_snake_case_aliases(self) -> None:
        oauth = codex_auth._normalize_oauth(
            {"access_token": "at-1", "refresh_token": "rt-1", "account_id": "acct-1", "expires_in": 3600}
        )
        self.assertEqual(oauth["accessToken"], "at-1")
        self.assertEqual(oauth["refreshToken"], "rt-1")
        now_ms = int(time.time() * 1000)
        self.assertTrue(now_ms < oauth["expiresAt"] <= now_ms + 3600 * 1000 + 5000)

    def test_derives_account_id_from_id_token_claim(self) -> None:
        id_token = "h." + _b64url({"chatgpt_account_id": "acct-from-jwt"}) + ".sig"
        oauth = codex_auth._normalize_oauth({"accessToken": "at-1", "idToken": id_token})
        self.assertEqual(oauth["accountId"], "acct-from-jwt")
        # Preserved verbatim, not just consumed for the account_id claim —
        # write_derived_auth_json needs the raw id_token itself (codex
        # 0.145.0 requires tokens.id_token to be present, see
        # DERIVED_AUTH_JSON_REQUIRED_TOKEN_FIELDS).
        self.assertEqual(oauth["idToken"], id_token)

    def test_id_token_absent_when_not_supplied(self) -> None:
        oauth = codex_auth._normalize_oauth({"accessToken": "at-1", "accountId": "acct-1"})
        self.assertIsNone(oauth["idToken"])

    def test_derives_account_id_from_nested_auth_claim(self) -> None:
        id_token = "h." + _b64url({"https://api.openai.com/auth": {"chatgpt_account_id": "acct-nested"}}) + ".sig"
        oauth = codex_auth._normalize_oauth({"accessToken": "at-1", "idToken": id_token})
        self.assertEqual(oauth["accountId"], "acct-nested")

    def test_malformed_id_token_does_not_raise_and_yields_no_account_id(self) -> None:
        self.assertIsNone(codex_auth._account_id_from_id_token("not-a-jwt"))
        self.assertIsNone(codex_auth._account_id_from_id_token("a.b"))  # only 1 dot
        self.assertIsNone(codex_auth._account_id_from_id_token("a.%%%not-base64%%%.c"))


class CodexAuthPlatformSecretTests(unittest.TestCase):
    """load/save/clear round-trip against STATE_DIR (chown mocked — this
    sandbox is not root; the real chown(uid=0) path is exercised by the
    root-gated tests in test_isolation.py)."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._chown_patch = patch("os.chown", lambda *a, **k: None, create=True)
        self._chown_patch.start()
        # 0o440 在 Windows 上没有对应语义(只会把文件打成只读属性),而生产里写这个
        # 文件的进程是 root、本来就不受 mode 位约束。测试同样中性化掉,才验得到写路径本身。
        self._chmod_patch = patch("os.chmod", lambda *a, **k: None, create=True)
        self._chmod_patch.start()
        self._state_dir_patch = patch.object(codex_auth, "STATE_DIR", Path(self._tmpdir.name) / "codex-auth")
        self._state_dir_patch.start()
        codex_auth._oauth_cache = None  # type: ignore[attr-defined]

    def tearDown(self) -> None:
        codex_auth._cancel_proactive_renewal()  # type: ignore[attr-defined]
        codex_auth._oauth_cache = None  # type: ignore[attr-defined]
        codex_auth._refresh_inflight = False  # type: ignore[attr-defined]
        codex_auth._refresh_fail_token = None  # type: ignore[attr-defined]
        codex_auth._refresh_fail_count = 0  # type: ignore[attr-defined]
        codex_auth._refresh_fail_until = 0.0  # type: ignore[attr-defined]
        self._state_dir_patch.stop()
        self._chown_patch.stop()
        self._chmod_patch.stop()
        self._tmpdir.cleanup()

    def test_load_returns_none_when_unconfigured(self) -> None:
        self.assertIsNone(codex_auth.load_oauth(refresh_if_needed=False))

    def test_save_then_load_round_trips(self) -> None:
        codex_auth.save_oauth({"accessToken": "at-live", "refreshToken": "rt-hidden", "accountId": "acct-1"})
        loaded = codex_auth.load_oauth(refresh_if_needed=False)
        self.assertEqual(loaded["accessToken"], "at-live")
        self.assertEqual(loaded["accountId"], "acct-1")

    def test_public_meta_never_exposes_raw_refresh_token(self) -> None:
        meta = codex_auth.save_oauth({"accessToken": "at-live", "refreshToken": "rt-hidden", "accountId": "acct-1"})
        self.assertTrue(meta["has_refresh"])
        self.assertNotIn("rt-hidden", json.dumps(meta))
        self.assertNotIn("refreshToken", meta)
        self.assertNotIn("refresh_token", meta)

    def test_clear_removes_secret(self) -> None:
        codex_auth.save_oauth({"accessToken": "at-live", "accountId": "acct-1"})
        codex_auth.clear_oauth()
        self.assertIsNone(codex_auth.load_oauth(refresh_if_needed=False))

    def test_clear_is_idempotent_when_nothing_configured(self) -> None:
        codex_auth.clear_oauth()  # must not raise FileNotFoundError outward


class CodexAuthRefreshLogicTests(unittest.TestCase):
    """Refresh bookkeeping that must hold regardless of the (unverified) wire
    shape: fail-closed with no refresh token, backoff accounting."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._chown_patch = patch("os.chown", lambda *a, **k: None, create=True)
        self._chown_patch.start()
        # 0o440 在 Windows 上没有对应语义(只会把文件打成只读属性),而生产里写这个
        # 文件的进程是 root、本来就不受 mode 位约束。测试同样中性化掉,才验得到写路径本身。
        self._chmod_patch = patch("os.chmod", lambda *a, **k: None, create=True)
        self._chmod_patch.start()
        self._state_dir_patch = patch.object(codex_auth, "STATE_DIR", Path(self._tmpdir.name) / "codex-auth")
        self._state_dir_patch.start()
        codex_auth._oauth_cache = None  # type: ignore[attr-defined]

    def tearDown(self) -> None:
        codex_auth._cancel_proactive_renewal()  # type: ignore[attr-defined]
        codex_auth._oauth_cache = None  # type: ignore[attr-defined]
        codex_auth._refresh_inflight = False  # type: ignore[attr-defined]
        codex_auth._refresh_fail_token = None  # type: ignore[attr-defined]
        codex_auth._refresh_fail_count = 0  # type: ignore[attr-defined]
        codex_auth._refresh_fail_until = 0.0  # type: ignore[attr-defined]
        self._state_dir_patch.stop()
        self._chown_patch.stop()
        self._chmod_patch.stop()
        self._tmpdir.cleanup()

    def test_force_refresh_with_no_stored_credential_returns_none(self) -> None:
        self.assertIsNone(codex_auth.refresh_access_token(force=True))

    def test_force_refresh_without_refresh_token_fails_closed_not_silently(self) -> None:
        """codex's own refresh path is unusable once we hand it a
        refresh-token-less derived credential; the PLATFORM credential this
        function operates on must therefore report a clean None (caller can
        surface "re-authenticate"), never crash and never fabricate a token."""
        codex_auth.save_oauth({"accessToken": "at-expiring", "accountId": "acct-1"})
        with self.assertLogs("awb.codex_auth", level="ERROR"):
            result = codex_auth.refresh_access_token(force=True)
        self.assertIsNone(result)

    def test_non_expiring_token_is_returned_without_network_call(self) -> None:
        far_future = int(time.time() * 1000) + 3_600_000
        codex_auth.save_oauth(
            {"accessToken": "at-fresh", "refreshToken": "rt-1", "accountId": "acct-1", "expiresAt": far_future}
        )
        with patch("urllib.request.urlopen") as mocked:
            result = codex_auth.refresh_access_token(force=False)
            mocked.assert_not_called()
        self.assertEqual(result["accessToken"], "at-fresh")

    def test_refresh_backoff_escalates_then_resets_on_success(self) -> None:
        codex_auth._note_refresh_result("rt-1", ok=False)
        self.assertTrue(codex_auth._refresh_backoff_active("rt-1"))
        first_until = codex_auth._refresh_fail_until
        codex_auth._note_refresh_result("rt-1", ok=False)
        self.assertGreater(codex_auth._refresh_fail_until, first_until)
        codex_auth._note_refresh_result("rt-1", ok=True)
        self.assertFalse(codex_auth._refresh_backoff_active("rt-1"))

    def test_get_fresh_access_token_returns_none_cleanly_on_failure(self) -> None:
        self.assertIsNone(codex_auth.get_fresh_access_token())


class CodexConfigTomlContentTests(unittest.TestCase):
    """Pure string builders — the actual provider-lock content (计量后门的
    配置层闸)."""

    def test_gateway_config_locks_sentinel_env_key_and_url(self) -> None:
        content = codex_auth._gateway_config_toml("http://127.0.0.1:54321")
        # /v1 suffix is REQUIRED (2026-09-04 measurement): codex appends only
        # "/responses" to base_url, so the full path forwarded to the real
        # gateway must already be "<base>/v1" for the proxy to reproduce the
        # measured-working "{upstream}/v1/responses".
        self.assertIn('base_url = "http://127.0.0.1:54321/v1"', content)
        self.assertIn('env_key = "XDT_CODEX_API_KEY"', content)
        self.assertIn('wire_api = "responses"', content)
        self.assertIn('model_provider = "awbgw"', content)
        # Must never reference a real network gateway address as a literal
        # default, and must never smuggle OPENAI_* as the read env key.
        self.assertNotIn("OPENAI_API_KEY", content)
        # Per-session choices (C group's effort/permission mapping) must not
        # be baked into this platform-locked file — they arrive as `-c`
        # overrides at spawn time.
        self.assertNotIn("approval_policy", content)
        self.assertNotIn("sandbox_mode", content)

    def test_subscription_config_uses_native_chatgpt_auth(self) -> None:
        content = codex_auth._subscription_config_toml()
        self.assertIn("requires_openai_auth = true", content)
        self.assertIn("chatgpt.com/backend-api/codex", content)
        # Subscription mode must not also carry a gateway env_key — that
        # would leave two live auth paths active at once (dual-auth risk
        # explicitly called out for the auth.json/env pairing).
        self.assertNotIn("env_key", content)


class SyncCredentialsForOperatorTests(unittest.TestCase):
    """The exposed spawn-prep hook (方案 §1.5) — file-level half only; daemon
    lifecycle (guard/closeSession/dispose) is CodexHost's (A group)."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmpdir.name) / "operator-root"
        self._chown_patch = patch("os.chown", lambda *a, **k: None, create=True)
        self._chown_patch.start()
        # 0o440 在 Windows 上没有对应语义(只会把文件打成只读属性),而生产里写这个
        # 文件的进程是 root、本来就不受 mode 位约束。测试同样中性化掉,才验得到写路径本身。
        self._chmod_patch = patch("os.chmod", lambda *a, **k: None, create=True)
        self._chmod_patch.start()
        self._state_dir_patch = patch.object(codex_auth, "STATE_DIR", Path(self._tmpdir.name) / "codex-auth")
        self._state_dir_patch.start()
        self._mode_patch = patch.object(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
        self._mode_patch.start()
        codex_auth._oauth_cache = None  # type: ignore[attr-defined]

    def _sync(self, operator_id: str = "op_1", *, gateway_base_url: str | None, gid: int = 30001) -> bool:
        return codex_auth.sync_credentials_for_operator(
            operator_id, root=self._root, gid=gid, gateway_base_url=gateway_base_url
        )

    def tearDown(self) -> None:
        self._mode_patch.stop()
        self._state_dir_patch.stop()
        self._chown_patch.stop()
        self._chmod_patch.stop()
        codex_auth._oauth_cache = None  # type: ignore[attr-defined]
        self._tmpdir.cleanup()

    def test_gateway_mode_removes_any_stale_auth_json(self) -> None:
        auth_path = codex_auth.auth_json_source_path("op_1")
        auth_path.parent.mkdir(parents=True, exist_ok=True)
        auth_path.write_text('{"tokens":{"access_token":"stale"}}', encoding="utf-8")
        changed = self._sync(gateway_base_url="http://127.0.0.1:1")
        self.assertTrue(changed)
        self.assertFalse(auth_path.exists(), "stale auth.json must be removed in gateway mode")

    def test_gateway_mode_without_url_fails_closed(self) -> None:
        with self.assertRaises(codex_auth.CodexAuthError) as ctx:
            self._sync(gateway_base_url=None)
        self.assertEqual(ctx.exception.code, "codex_gateway_url_missing")

    def test_gateway_mode_second_call_is_a_no_op(self) -> None:
        self._sync(gateway_base_url="http://127.0.0.1:1")
        changed_again = self._sync(gateway_base_url="http://127.0.0.1:1")
        self.assertFalse(changed_again, "identical content re-synced must report unchanged")

    def test_gateway_mode_url_rotation_is_reported_as_changed(self) -> None:
        self._sync(gateway_base_url="http://127.0.0.1:1")
        changed = self._sync(gateway_base_url="http://127.0.0.1:2")
        self.assertTrue(changed)

    def test_subscription_mode_without_platform_oauth_fails_closed(self) -> None:
        self._mode_patch.stop()
        self._mode_patch = patch.object(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
        self._mode_patch.start()
        with self.assertRaises(codex_auth.CodexAuthError) as ctx:
            self._sync(gateway_base_url=None)
        self.assertEqual(ctx.exception.code, "codex_subscription_not_configured")

    def test_subscription_mode_writes_only_the_whitelisted_fields(self) -> None:
        """方案 §3.4b explicit requirement: never dump the platform's full
        oauth blob (which carries the refresh token) into the per-operator
        derived file — whitelist is DERIVED_AUTH_JSON_REQUIRED_TOKEN_FIELDS
        (widened to 3 fields by the 2026-09-04 id_token finding; the
        never-dump-everything rule itself did not change)."""
        self._mode_patch.stop()
        self._mode_patch = patch.object(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
        self._mode_patch.start()
        codex_auth.save_oauth(
            {
                "accessToken": "at-live",
                "refreshToken": "rt-must-not-leak",
                "accountId": "acct-1",
                "idToken": "idt-live",
            }
        )
        self._sync(gateway_base_url=None)
        derived = json.loads(codex_auth.auth_json_source_path("op_1").read_text(encoding="utf-8"))
        self.assertEqual(
            derived,
            {"tokens": {"access_token": "at-live", "account_id": "acct-1", "id_token": "idt-live"}},
        )
        self.assertNotIn("rt-must-not-leak", json.dumps(derived))

    def test_subscription_mode_missing_id_token_fails_loud(self) -> None:
        """codex 0.145.0 实测:缺 id_token 的 auth.json 会被 codex 拒绝解析。
        sync_credentials_for_operator 必须在写入时就炸,不能吞掉写一份
        codex 起不来的半成品文件（契约 §6）。"""
        self._mode_patch.stop()
        self._mode_patch = patch.object(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
        self._mode_patch.start()
        codex_auth.save_oauth({"accessToken": "at-live", "accountId": "acct-1"})  # no idToken
        with self.assertRaises(codex_auth.CodexAuthError) as ctx:
            self._sync(gateway_base_url=None)
        self.assertEqual(ctx.exception.code, "codex_auth_missing_required_field")
        self.assertFalse(codex_auth.auth_json_source_path("op_1").exists())

    def test_extra_ro_bind_pairs_reflect_current_files(self) -> None:
        self.assertEqual(codex_auth.extra_ro_bind_pairs_for_operator(self._root, "op_1"), [])
        self._sync(gateway_base_url="http://127.0.0.1:1")
        pairs = codex_auth.extra_ro_bind_pairs_for_operator(self._root, "op_1")
        # Gateway mode: config.toml only, no auth.json.
        dests = [dest for _src, dest in pairs]
        self.assertTrue(any(dest.endswith("config.toml") for dest in dests))
        self.assertFalse(any(dest.endswith("auth.json") for dest in dests))
        for src, dest in pairs:
            self.assertTrue(os.path.isabs(src))
            self.assertTrue(dest.startswith(str(self._root)))

    def test_plugin_state_merges_into_generated_config_toml(self) -> None:
        """插件页装/启停走的是 operator 可写的 state.json，config.toml 本身
        每次都整份重生——这条钉死合并这一步真的发生了,而且不影响原有的
        provider 锁内容。"""
        state_path = self._root / "home" / ".codex" / "plugins" / "state.json"
        state_path.parent.mkdir(parents=True)
        state_path.write_text(
            json.dumps({"demo@beatrice-local": True, "off@beatrice-local": False}),
            encoding="utf-8",
        )
        self._sync(gateway_base_url="http://127.0.0.1:1")
        content = codex_auth.config_toml_source_path("op_1").read_text(encoding="utf-8")
        self.assertIn('base_url = "http://127.0.0.1:1/v1"', content)  # provider lock intact
        self.assertIn('[plugins."demo@beatrice-local"]', content)
        self.assertIn('[plugins."off@beatrice-local"]', content)
        # 段落顺序:name 在 dict 里按 sorted(key) 排,off 排在 demo 前面。
        off_idx = content.index('[plugins."off@beatrice-local"]')
        self.assertIn("enabled = false", content[off_idx : off_idx + 60])
        demo_idx = content.index('[plugins."demo@beatrice-local"]')
        self.assertIn("enabled = true", content[demo_idx : demo_idx + 60])

    def test_plugin_state_missing_file_does_not_break_sync(self) -> None:
        changed = self._sync(gateway_base_url="http://127.0.0.1:1")
        self.assertTrue(changed)
        content = codex_auth.config_toml_source_path("op_1").read_text(encoding="utf-8")
        self.assertNotIn("[plugins.", content)

    def test_plugin_state_with_suspicious_key_is_dropped(self) -> None:
        """state.json 正常只有 fs.py 写得进去,但这里拼的是计量闸门本身的
        config.toml——防御性丢弃任何带引号/反斜杠的 key,不能让它跑进生成的
        TOML 里破坏结构。"""
        state_path = self._root / "home" / ".codex" / "plugins" / "state.json"
        state_path.parent.mkdir(parents=True)
        state_path.write_text(
            json.dumps({'evil"@beatrice-local': True, "no-at-sign": True}), encoding="utf-8"
        )
        self._sync(gateway_base_url="http://127.0.0.1:1")
        content = codex_auth.config_toml_source_path("op_1").read_text(encoding="utf-8")
        self.assertNotIn("evil", content)
        self.assertNotIn("no-at-sign", content)

    def test_config_write_reuses_the_inode_across_syncs(self) -> None:
        """**这条是 ro-bind 能否看到新内容的前提,不是风格偏好。**

        config.toml 是 bwrap ro-bind 挂进 $CODEX_HOME 的,而 bind mount 绑的是
        inode 不是路径:用 ``tmp + rename`` 换一份新 inode 上去,路径层面确实更新
        了,沙箱里读到的还是旧内容——插件开关"存上了"却永远不生效,且没有任何报错。
        2026-09-17 lab 实测确认。所以每次同步必须落回同一个 inode。
        """
        self._sync(gateway_base_url="http://127.0.0.1:1")
        path = codex_auth.config_toml_source_path("op_1")
        first_ino = os.stat(path).st_ino
        self._sync(gateway_base_url="http://127.0.0.1:2")
        self.assertEqual(
            os.stat(path).st_ino,
            first_ino,
            "config.toml must be overwritten in place — a new inode is invisible through the ro-bind",
        )
        self.assertIn("http://127.0.0.1:2/v1", path.read_text(encoding="utf-8"))

    def test_atomic_write_would_change_the_inode(self) -> None:
        """上一条的反面对照:坐实「tmp + rename 会换 inode」这个机制本身,
        别让以后有人以为原地写只是洁癖、把这条改回 ``_atomic_write``。"""
        target = Path(self._tmpdir.name) / "ino-probe.txt"
        codex_auth._atomic_write(target, "one", uid=0, gid=0, mode=0o600)
        first_ino = os.stat(target).st_ino
        codex_auth._atomic_write(target, "two", uid=0, gid=0, mode=0o600)
        self.assertNotEqual(
            os.stat(target).st_ino,
            first_ino,
            "_atomic_write is expected to replace the inode; if that ever stops being true this note can be revisited",
        )

    def test_in_place_write_leaves_no_temp_files(self) -> None:
        """原地写没有 rename 的原子性,靠的是「先整份写、再 ftruncate」。平台状态
        目录是 root-owned,谁也不会去清残渣,所以这条路径一个 tmp 都不该留。"""
        self._sync(gateway_base_url="http://127.0.0.1:1")
        state_dir = codex_auth.config_toml_source_path("op_1").parent
        leftovers = [p.name for p in state_dir.iterdir() if p.name.endswith(".tmp")]
        self.assertEqual(leftovers, [])
        self.assertTrue(codex_auth.config_toml_source_path("op_1").read_text(encoding="utf-8").strip())


class HookTrustConfigTests(unittest.TestCase):
    """``[hooks.state.*]`` — 只读闸门的第二个受害者。

    codex 只执行它信得过的 hook,而信任记录写在 config.toml 里(就是被只读挂载
    的那份),所以插件自带的 hook 装了也永远不跑。hash 一律由 codex 自己算、平台
    从 ``hooks/list`` 原样取(见 ``CodexHost.trust_plugin_hooks``),这里只管把它
    拼进生成的文件。
    """

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmpdir.name) / "operator-root"
        self._chown_patch = patch("os.chown", lambda *a, **k: None, create=True)
        self._chown_patch.start()
        # 0o440 在 Windows 上没有对应语义(只会把文件打成只读属性),而生产里写这个
        # 文件的进程是 root、本来就不受 mode 位约束。测试同样中性化掉,才验得到写路径本身。
        self._chmod_patch = patch("os.chmod", lambda *a, **k: None, create=True)
        self._chmod_patch.start()
        self._state_dir_patch = patch.object(codex_auth, "STATE_DIR", Path(self._tmpdir.name) / "codex-auth")
        self._state_dir_patch.start()
        self._mode_patch = patch.object(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
        self._mode_patch.start()

    def tearDown(self) -> None:
        self._mode_patch.stop()
        self._state_dir_patch.stop()
        self._chown_patch.stop()
        self._chmod_patch.stop()
        self._tmpdir.cleanup()

    def _write_trust(self, payload: object) -> None:
        path = self._root / "home" / ".codex" / "plugins" / "hook-trust.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            payload if isinstance(payload, str) else json.dumps(payload), encoding="utf-8"
        )

    def _sync(self) -> str:
        codex_auth.sync_credentials_for_operator(
            "op_1", root=self._root, gid=30001, gateway_base_url="http://127.0.0.1:1"
        )
        return codex_auth.config_toml_source_path("op_1").read_text(encoding="utf-8")

    def test_hook_trust_merges_into_generated_config_toml(self) -> None:
        key = "ponytail@ponytail:hooks/claude-codex-hooks.json:session_start:0:0"
        self._write_trust({key: "sha256:abc123"})
        content = self._sync()
        self.assertIn(f'[hooks.state."{key}"]', content)
        self.assertIn('trusted_hash = "sha256:abc123"', content)
        # provider 锁内容必须原样保留——信任段落只能追加。
        self.assertIn('base_url = "http://127.0.0.1:1/v1"', content)

    def test_missing_hook_trust_file_does_not_break_sync(self) -> None:
        content = self._sync()
        self.assertNotIn("[hooks.state", content)
        self.assertIn("model_provider", content)

    def test_corrupt_hook_trust_file_does_not_break_sync(self) -> None:
        """记账坏了只该丢信任,不该让计量闸门写不出来 —— 起不来 daemon 事小,
        生成一份绕开 provider 锁的配置事大。"""
        self._write_trust("{not json")
        content = self._sync()
        self.assertNotIn("[hooks.state", content)
        self.assertIn("model_provider", content)

    def test_unsafe_hook_key_and_hash_are_dropped(self) -> None:
        """拼的是计量闸门本身,宁可丢一条信任也不让引号/换行把 TOML 结构拆了。"""
        self._write_trust(
            {
                'evil"]\nmodel_provider = "openai': "sha256:dead",
                "ok:key": 'sha256:x"\ninjected = true',
                "good:key": "sha256:fine",
            }
        )
        content = self._sync()
        self.assertIn('[hooks.state."good:key"]', content)
        self.assertIn('trusted_hash = "sha256:fine"', content)
        self.assertNotIn("injected", content)
        self.assertNotIn("sha256:dead", content)
        self.assertNotIn("sha256:x", content)

    def test_hook_trust_change_is_reported_as_changed(self) -> None:
        """信任变了就是内容变了:sync 的 changed 判据要认它,否则调用方会以为
        凭证没动而不去推 reload。"""
        self.assertTrue(
            codex_auth.sync_credentials_for_operator(
                "op_1", root=self._root, gid=30001, gateway_base_url="http://127.0.0.1:1"
            )
        )
        self.assertFalse(
            codex_auth.sync_credentials_for_operator(
                "op_1", root=self._root, gid=30001, gateway_base_url="http://127.0.0.1:1"
            )
        )
        self._write_trust({"k:1": "sha256:v1"})
        self.assertTrue(
            codex_auth.sync_credentials_for_operator(
                "op_1", root=self._root, gid=30001, gateway_base_url="http://127.0.0.1:1"
            )
        )

    def test_subscription_mode_also_carries_hook_trust(self) -> None:
        """订阅模式同样只读挂载,同样挡 hook 信任 —— 别只在网关模式拼。"""
        self._mode_patch.stop()
        self._mode_patch = patch.object(
            engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION
        )
        self._mode_patch.start()
        codex_auth.save_oauth({"accessToken": "at", "accountId": "acct", "idToken": "idt"})
        self._write_trust({"k:1": "sha256:v1"})
        codex_auth.sync_credentials_for_operator(
            "op_1", root=self._root, gid=30001, gateway_base_url=None
        )
        content = codex_auth.config_toml_source_path("op_1").read_text(encoding="utf-8")
        self.assertIn('[hooks.state."k:1"]', content)


class ReadConfigTomlTextTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._state_dir_patch = patch.object(codex_auth, "STATE_DIR", Path(self._tmpdir.name) / "codex-auth")
        self._state_dir_patch.start()
        self._chown_patch = patch("os.chown", lambda *a, **k: None, create=True)
        self._chown_patch.start()
        self._chmod_patch = patch("os.chmod", lambda *a, **k: None, create=True)
        self._chmod_patch.start()

    def tearDown(self) -> None:
        self._chmod_patch.stop()
        self._chown_patch.stop()
        self._state_dir_patch.stop()
        self._tmpdir.cleanup()

    def test_returns_none_before_first_write(self) -> None:
        self.assertIsNone(codex_auth.read_config_toml_text("op_never_synced"))


class WriteDerivedAuthJsonValidationTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._state_dir_patch = patch.object(codex_auth, "STATE_DIR", Path(self._tmpdir.name) / "codex-auth")
        self._state_dir_patch.start()

    def tearDown(self) -> None:
        self._state_dir_patch.stop()
        self._tmpdir.cleanup()

    def test_rejects_empty_access_token(self) -> None:
        with self.assertRaises(codex_auth.CodexAuthError) as ctx:
            codex_auth.write_derived_auth_json(
                "op_1", gid=30001, access_token="  ", account_id="acct-1", id_token="idt-1"
            )
        self.assertEqual(ctx.exception.code, "codex_auth_missing_required_field")
        self.assertIn("access_token", ctx.exception.message)

    def test_rejects_empty_account_id(self) -> None:
        with self.assertRaises(codex_auth.CodexAuthError) as ctx:
            codex_auth.write_derived_auth_json(
                "op_1", gid=30001, access_token="at-1", account_id="", id_token="idt-1"
            )
        self.assertEqual(ctx.exception.code, "codex_auth_missing_required_field")
        self.assertIn("account_id", ctx.exception.message)

    def test_rejects_missing_id_token(self) -> None:
        """codex 0.145.0 实测:auth.json 缺 tokens.id_token 直接拒绝解析
        ("missing field `id_token`"),会话起不来 —— 这条必须在写入时就拒绝,
        不能等到 daemon 起不来才发现（契约 §6 fail-loud）。"""
        with self.assertRaises(codex_auth.CodexAuthError) as ctx:
            codex_auth.write_derived_auth_json(
                "op_1", gid=30001, access_token="at-1", account_id="acct-1", id_token=""
            )
        self.assertEqual(ctx.exception.code, "codex_auth_missing_required_field")
        self.assertIn("id_token", ctx.exception.message)


class StateDirDerivesFromAwbDataDirTests(unittest.TestCase):
    """STATE_DIR must live under AWB_DATA_DIR (a mounted volume), not a
    hardcoded /opt/awb path (the image's writable layer, wiped on every
    rebuild — see docker-compose.yml's beatrice-node-*-data volume)."""

    def setUp(self) -> None:
        self._prev = os.environ.get("AWB_DATA_DIR")

    def tearDown(self) -> None:
        if self._prev is None:
            os.environ.pop("AWB_DATA_DIR", None)
        else:
            os.environ["AWB_DATA_DIR"] = self._prev

    def test_derives_from_awb_data_dir_env(self) -> None:
        os.environ["AWB_DATA_DIR"] = "/data"
        self.assertEqual(codex_auth._codex_auth_root(), Path("/data/codex-auth"))

    def test_falls_back_to_relative_data_when_unset(self) -> None:
        """Same default Settings.data_dir itself uses (config.py) when
        AWB_DATA_DIR is not set — local/dev runs without Docker, not a new
        fallback branch of its own."""
        os.environ.pop("AWB_DATA_DIR", None)
        self.assertEqual(codex_auth._codex_auth_root(), Path("./data/codex-auth"))

    def test_never_resolves_under_the_image_install_root(self) -> None:
        os.environ["AWB_DATA_DIR"] = "/data"
        root = codex_auth._codex_auth_root()
        self.assertFalse(str(root).startswith("/opt/awb"))


if __name__ == "__main__":
    unittest.main()
