from __future__ import annotations

import argparse
import io
import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import HTTPError, URLError

_CONTROL_DIR = Path(__file__).resolve().parent
_ROLE_DIR = _CONTROL_DIR.parent
for _p in (_ROLE_DIR.parent / "shared", _ROLE_DIR, _CONTROL_DIR):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

import awbctl  # noqa: E402


class FakeResponse:
    def __init__(self, payload: object) -> None:
        self.body = json.dumps(payload).encode("utf-8")

    def __enter__(self) -> FakeResponse:
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def read(self) -> bytes:
        return self.body


class AwbctlNodeOpsTest(unittest.TestCase):
    def run_cli(self, argv: list[str]) -> tuple[int, str, str]:
        stdout = io.StringIO()
        stderr = io.StringIO()
        with patch.dict(
            os.environ,
            {
                "AWB_ROLE": "execution-node",
                "AWB_NODE_CREDENTIAL": "node-secret",
            },
            clear=False,
        ), patch("sys.stdout", stdout), patch("sys.stderr", stderr):
            code = awbctl.main(argv)
        return code, stdout.getvalue(), stderr.getvalue()

    @patch("awbctl.urlopen")
    def test_node_commands_call_local_internal_admin_api(self, mocked_urlopen: Mock) -> None:
        cases = [
            (["node", "status"], "GET", "/node/status", None),
            (["claude", "status"], "GET", "/claude/status", None),
            (["session", "list"], "GET", "/sessions", None),
            (["session", "stop", "sess/a b"], "POST", "/sessions/sess%2Fa%20b/stop", b"{}"),
            (["orphan", "reap"], "POST", "/orphans/reap", b"{}"),
            (["credential", "status"], "GET", "/credential/status", None),
        ]
        for argv, method, path, body in cases:
            with self.subTest(argv=argv):
                mocked_urlopen.reset_mock()
                mocked_urlopen.return_value = FakeResponse({"ok": True, "command": argv})
                code, stdout, stderr = self.run_cli(argv)
                self.assertEqual(awbctl.EXIT_OK, code)
                self.assertTrue(json.loads(stdout)["ok"])
                self.assertEqual("", stderr)
                request = mocked_urlopen.call_args.args[0]
                self.assertEqual(method, request.get_method())
                self.assertEqual(
                    f"http://127.0.0.1:8788/internal/admin{path}",
                    request.full_url,
                )
                self.assertEqual("Bearer node-secret", request.get_header("Authorization"))
                self.assertEqual(body, request.data)

    @patch("awbctl.urlopen")
    def test_http_401_has_stable_auth_exit_code(self, mocked_urlopen: Mock) -> None:
        mocked_urlopen.side_effect = self.http_error(
            401, {"ok": False, "code": "node_ops_unauthorized", "error": "unauthorized"}
        )
        code, stdout, stderr = self.run_cli(["node", "status"])
        self.assertEqual(awbctl.EXIT_AUTH, code)
        self.assertEqual("", stdout)
        self.assertEqual("node_ops_unauthorized", json.loads(stderr)["code"])

    @patch("awbctl.urlopen")
    def test_http_404_has_stable_not_found_exit_code(self, mocked_urlopen: Mock) -> None:
        mocked_urlopen.side_effect = self.http_error(
            404, {"ok": False, "code": "session_not_found", "error": "not found"}
        )
        code, _, stderr = self.run_cli(["session", "stop", "missing"])
        self.assertEqual(awbctl.EXIT_NOT_FOUND, code)
        self.assertEqual("session_not_found", json.loads(stderr)["code"])

    @patch("awbctl.urlopen")
    def test_http_500_has_stable_server_exit_code(self, mocked_urlopen: Mock) -> None:
        mocked_urlopen.side_effect = self.http_error(
            500, {"ok": False, "code": "internal", "error": "failed"}
        )
        code, _, stderr = self.run_cli(["orphan", "reap"])
        self.assertEqual(awbctl.EXIT_SERVER, code)
        self.assertEqual("internal", json.loads(stderr)["code"])

    @patch("awbctl.urlopen")
    def test_connection_failure_has_stable_unavailable_exit_code(
        self, mocked_urlopen: Mock
    ) -> None:
        mocked_urlopen.side_effect = URLError("connection refused")
        code, stdout, stderr = self.run_cli(["claude", "status"])
        self.assertEqual(awbctl.EXIT_UNAVAILABLE, code)
        self.assertEqual("", stdout)
        self.assertEqual("node_ops_unavailable", json.loads(stderr)["code"])

    def test_credential_rotation_requires_control_plane(self) -> None:
        code, stdout, stderr = self.run_cli(["credential", "rotate"])
        self.assertEqual(awbctl.EXIT_FORBIDDEN, code)
        self.assertEqual("", stdout)
        self.assertEqual("control_plane_required", json.loads(stderr)["code"])

    def test_argument_errors_are_json(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()
        with patch("sys.stdout", stdout), patch("sys.stderr", stderr):
            with self.assertRaises(SystemExit) as raised:
                awbctl.main(["session", "stop"])
        self.assertEqual(awbctl.EXIT_USAGE, raised.exception.code)
        self.assertEqual("", stdout.getvalue())
        self.assertEqual("usage_error", json.loads(stderr.getvalue())["code"])

    def test_missing_credential_has_stable_auth_exit_code(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()
        with patch.dict(
            os.environ,
            {"AWB_ROLE": "execution-node"},
            clear=True,
        ), patch("sys.stdout", stdout), patch("sys.stderr", stderr):
            code = awbctl.main(["credential", "status"])
        self.assertEqual(awbctl.EXIT_AUTH, code)
        self.assertEqual("node_ops_credential_missing", json.loads(stderr.getvalue())["code"])

    def test_removed_standalone_commands_are_not_registered(self) -> None:
        parser = awbctl.build_parser()
        removed = [
            ["operator", "create", "alice"],
            ["operator", "list"],
            ["operator", "reset-password", "alice"],
            ["operator", "set-active", "alice", "--active", "0"],
            ["workspace", "create", "--operator", "alice", "demo"],
        ]
        for argv in removed:
            with self.subTest(argv=argv), patch("sys.stderr", io.StringIO()):
                with self.assertRaises(SystemExit) as raised:
                    parser.parse_args(argv)
                self.assertEqual(awbctl.EXIT_USAGE, raised.exception.code)

    def test_legacy_client_token_commands_are_not_registered(self) -> None:
        parser = awbctl.build_parser()
        for argv in (["token", "list"], ["client-profile", "--operator", "alice"]):
            with self.subTest(argv=argv), patch("sys.stderr", io.StringIO()):
                with self.assertRaises(SystemExit) as raised:
                    parser.parse_args(argv)
                self.assertEqual(awbctl.EXIT_USAGE, raised.exception.code)

    def test_ensure_os_does_not_create_missing_projection(self) -> None:
        store = Mock()
        store.get_operator_by_name.return_value = None
        settings = Mock()
        stderr = io.StringIO()
        with patch("awbctl._store_from_args", return_value=(store, settings)), patch(
            "awbctl.ensure_unix_user"
        ) as ensure_user, patch("sys.stderr", stderr):
            code = awbctl.cmd_operator_ensure_os(argparse.Namespace(name="missing"))
        self.assertEqual(awbctl.EXIT_NOT_FOUND, code)
        ensure_user.assert_not_called()
        store.create_operator.assert_not_called()
        self.assertIn("unknown operator missing", stderr.getvalue())

    def test_execution_node_keeps_local_emergency_commands(self) -> None:
        emergency = [
            (["operator", "doctor", "alice"], awbctl.cmd_operator_doctor),
            (["operator", "ensure-os", "alice"], awbctl.cmd_operator_ensure_os),
            (["operator", "provision-os", "alice"], awbctl.cmd_operator_provision_os),
            (["operator", "ensure-root", "alice"], awbctl.cmd_operator_ensure_root),
        ]
        for argv, handler in emergency:
            with self.subTest(argv=argv), patch.object(
                awbctl, handler.__name__, return_value=0
            ) as mocked_handler:
                parser = awbctl.build_parser()
                args = parser.parse_args(argv)
                args.func = mocked_handler
                with patch("awbctl.build_parser", return_value=Mock(parse_args=Mock(return_value=args))):
                    code, _, _ = self.run_cli(argv)
                self.assertEqual(awbctl.EXIT_OK, code)
                mocked_handler.assert_called_once_with(args)

    @staticmethod
    def http_error(status: int, payload: object) -> HTTPError:
        body = io.BytesIO(json.dumps(payload).encode("utf-8"))
        return HTTPError("http://node.test", status, "error", {}, body)


if __name__ == "__main__":
    unittest.main()
