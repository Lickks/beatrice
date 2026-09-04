#!/usr/bin/env python3
"""Unit tests for operator-visible credential redaction."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.engine import engine_auth
from awb_node import secret_filter  # noqa: E402


class SecretFilterTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.store = MagicMock()
        self.store.get_platform_setting.return_value = {
            "mode": engine_auth.MODE_SUBSCRIPTION
        }
        engine_auth.configure(store=self.store, data_dir=Path(self._tmpdir.name))
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]
        secret_filter._cached = None  # type: ignore[attr-defined]
        engine_auth.save_oauth(
            {
                "accessToken": "sk-ant-secret-access-XYZ123456789",
                "refreshToken": "rt-secret-refresh-ABCDEFG",
            }
        )

    def tearDown(self) -> None:
        engine_auth._cancel_proactive_renewal()  # type: ignore[attr-defined]
        engine_auth._oauth_cache = None  # type: ignore[attr-defined]
        secret_filter._cached = None  # type: ignore[attr-defined]
        self._tmpdir.cleanup()

    def test_redact_text_replaces_access_and_refresh(self) -> None:
        secrets = secret_filter.collect_secret_values()
        text = "token=sk-ant-secret-access-XYZ123456789 refresh=rt-secret-refresh-ABCDEFG"
        out = secret_filter.redact_text(text, secrets)
        self.assertNotIn("sk-ant-secret-access-XYZ123456789", out)
        self.assertNotIn("rt-secret-refresh-ABCDEFG", out)
        self.assertIn(secret_filter.REDACTED, out)

    def test_redact_text_replaces_base64(self) -> None:
        import base64

        raw = "sk-ant-secret-access-XYZ123456789"
        encoded = base64.b64encode(raw.encode()).decode()
        secrets = secret_filter.collect_secret_values()
        out = secret_filter.redact_text(f"b64={encoded}", secrets)
        self.assertNotIn(encoded, out)
        self.assertIn(secret_filter.REDACTED, out)

    def test_redact_json_line(self) -> None:
        secrets = secret_filter.collect_secret_values()
        line = json.dumps(
            {"type": "tool_result", "content": "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-secret-access-XYZ123456789"}
        )
        out = secret_filter.redact_json_line(line, secrets)
        self.assertNotIn("sk-ant-secret-access-XYZ123456789", out)
        parsed = json.loads(out)
        self.assertEqual(parsed["type"], "tool_result")

    def test_short_values_not_redacted(self) -> None:
        out = secret_filter.redact_text("hello world", secrets=("short",))
        self.assertEqual(out, "hello world")

    def test_redact_mechanism_is_value_based_not_anthropic_shaped(self) -> None:
        """redact_text/redact_obj are pure value substitution — they do not
        parse or validate what a secret 'looks like'. Feeding an existing
        allowlisted key name a codex-shaped value proves the substitution
        itself carries no Anthropic-specific assumption; only *which keys*
        collect_secret_values() looks at is Claude-specific today (the real,
        separately-documented gap — see the next test)."""
        secrets = secret_filter.collect_secret_values(
            extra={"ANTHROPIC_API_KEY": "codex-access-secret-ABCDEFGH1234"}
        )
        out = secret_filter.redact_text(
            "Authorization: Bearer codex-access-secret-ABCDEFGH1234", secrets
        )
        self.assertNotIn("codex-access-secret-ABCDEFGH1234", out)
        self.assertIn(secret_filter.REDACTED, out)

    def test_collect_secret_values_does_not_yet_auto_collect_codex_token(self) -> None:
        """Documents a real, current gap instead of hiding it: today
        collect_secret_values() only ever consults engine_auth's Claude oauth
        cache. Codex's platform access token (engine.codex_auth) is not yet
        auto-collected for redaction — that wiring is a change to
        awb_node/secret_filter.py, outside this group's file scope. Whoever
        adds that wiring should also flip this assertion; leaving it green
        unnoticed would quietly hide the gap instead of tracking it."""
        from awb_common.engine import codex_auth

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            codex_auth, "STATE_DIR", Path(tmp) / "codex-auth"
        ), patch("os.chown", lambda *a, **k: None):
            try:
                codex_auth.save_oauth(
                    {"accessToken": "codex-secret-should-be-collected-XYZ", "accountId": "acct-1"}
                )
                secrets = secret_filter.collect_secret_values()
                self.assertNotIn("codex-secret-should-be-collected-XYZ", secrets)
            finally:
                codex_auth._oauth_cache = None  # type: ignore[attr-defined]
                codex_auth._cancel_proactive_renewal()  # type: ignore[attr-defined]


if __name__ == "__main__":
    unittest.main()
