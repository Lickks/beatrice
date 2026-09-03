"""Unit tests for AWB interactive term (no live PTY required for most cases)."""

from __future__ import annotations

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import MagicMock

from awb_server.core.store import Operator, Workspace
from awb_server.core.isolation import build_bwrap_command
from awb_server.session.term import (
    TermError,
    TermHost,
    TermSession,
    _MAX_SESSIONS_PER_OPERATOR,
    _is_control_json,
    discover_term_hide_paths,
    operator_term_helper_dir,
    pick_shell,
    resolve_workspace_root,
    strip_agent_env,
    write_term_bashrc,
    write_term_deny_bin,
)


def _op(root: Path) -> Operator:
    return Operator(
        id="op_test",
        name="alice",
        display_name="Alice",
        personal_root=str(root),
        created_at="2026-01-01T00:00:00+08:00",
        unix_user="awb_alice",
        unix_uid=30001,
        unix_gid=30001,
        home_dir=str(root / "home"),
    )


class TermHelpersTest(unittest.TestCase):
    def test_control_json_resize(self) -> None:
        obj = _is_control_json('{"type":"resize","cols":120,"rows":40}')
        assert obj is not None
        self.assertEqual(obj["type"], "resize")
        self.assertEqual(obj["cols"], 120)

    def test_control_json_rejects_raw_prompt(self) -> None:
        self.assertIsNone(_is_control_json("echo hello"))
        self.assertIsNone(_is_control_json("{not json"))
        self.assertIsNone(_is_control_json('{"cols":1}'))  # no type

    def test_pick_shell_allowlisted(self) -> None:
        shell = pick_shell()
        self.assertTrue(shell.endswith("bash") or shell.endswith("sh"))

    def test_resolve_workspace_ok(self) -> None:
        with TemporaryDirectory() as td:
            root = Path(td)
            ws_path = root / "workspaces" / "default"
            ws_path.mkdir(parents=True)
            op = _op(root)
            store = MagicMock()
            store.get_workspace.return_value = Workspace(
                id="ws_1",
                operator_id=op.id,
                name="default",
                path=str(ws_path),
                created_at="t",
            )
            resolved = resolve_workspace_root(store, op, "default")
            self.assertEqual(resolved, ws_path.resolve())

    def test_resolve_workspace_escape(self) -> None:
        with TemporaryDirectory() as td:
            root = Path(td) / "op"
            root.mkdir()
            outside = Path(td) / "outside"
            outside.mkdir()
            op = _op(root)
            store = MagicMock()
            store.get_workspace.return_value = Workspace(
                id="ws_1",
                operator_id=op.id,
                name="evil",
                path=str(outside),
                created_at="t",
            )
            with self.assertRaises(TermError) as ctx:
                resolve_workspace_root(store, op, "evil")
            self.assertEqual(ctx.exception.code, "fs_path_escape")

    def test_resolve_workspace_missing_key(self) -> None:
        with TemporaryDirectory() as td:
            op = _op(Path(td))
            store = MagicMock()
            with self.assertRaises(TermError) as ctx:
                resolve_workspace_root(store, op, "")
            self.assertEqual(ctx.exception.code, "bad_params")

    def test_resolve_workspace_not_found(self) -> None:
        with TemporaryDirectory() as td:
            op = _op(Path(td))
            store = MagicMock()
            store.get_workspace.return_value = None
            with self.assertRaises(TermError) as ctx:
                resolve_workspace_root(store, op, "nope")
            self.assertEqual(ctx.exception.code, "not_found")

    def test_resolve_workspace_rejects_state_dir(self) -> None:
        with TemporaryDirectory() as td:
            root = Path(td)
            state = root / "state"
            state.mkdir(parents=True)
            op = _op(root)
            store = MagicMock()
            store.get_workspace.return_value = Workspace(
                id="ws_1",
                operator_id=op.id,
                name="state",
                path=str(state),
                created_at="t",
            )
            with self.assertRaises(TermError) as ctx:
                resolve_workspace_root(store, op, "state")
            self.assertEqual(ctx.exception.code, "fs_path_forbidden")

    def test_strip_agent_env_removes_creds(self) -> None:
        env = {
            "PATH": "/usr/bin",
            "HOME": "/tmp/home",
            "ANTHROPIC_API_KEY": "sk-secret",
            "ANTHROPIC_BASE_URL": "http://127.0.0.1:1",
            "CLAUDE_CODE_OAUTH_TOKEN": "oauth",
            "CC_MGR_FOO": "1",
            "TERM": "xterm-256color",
        }
        out = strip_agent_env(env)
        self.assertEqual(out.get("PATH"), "/usr/bin")
        self.assertEqual(out.get("TERM"), "xterm-256color")
        self.assertNotIn("ANTHROPIC_API_KEY", out)
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", out)
        self.assertNotIn("CC_MGR_FOO", out)

    def test_deny_bin_stubs_exist(self) -> None:
        with TemporaryDirectory() as td:
            bin_dir = write_term_deny_bin(Path(td))
            claude = bin_dir / "claude"
            self.assertTrue(claude.is_file())
            body = claude.read_text(encoding="utf-8")
            self.assertIn("disabled in the interactive terminal", body)

    def test_bwrap_term_mode_skips_ccmgr_and_hides_claude(self) -> None:
        with TemporaryDirectory() as td:
            root = Path(td) / "alice"
            (root / "home").mkdir(parents=True)
            ws = root / "workspaces" / "default"
            ws.mkdir(parents=True)
            state = root / "state"
            (state / "ccmgr").mkdir(parents=True)
            # Fake claude binary to hide.
            fake = Path(td) / "claude-bin"
            fake.write_text("#!/bin/sh\necho real\n", encoding="utf-8")
            op = _op(root)
            op.home_dir = str(root / "home")
            hidden = discover_term_hide_paths(op)
            self.assertTrue(any(Path(p).resolve() == state.resolve() for p in hidden))
            helper = operator_term_helper_dir(home_dir=Path(op.home_dir), operator=op)
            self.assertTrue(str(helper).replace("\\", "/").endswith("/home/.awb/term"))
            argv = build_bwrap_command(
                op,
                ["/bin/bash", "-i"],
                cwd=ws,
                uid=30001,
                gid=30001,
                include_agent_tools=False,
                hide_paths=[str(fake), str(state)],
            )
            joined = " ".join(argv)
            self.assertNotIn("/opt/awb/cc-mgr", joined)
            self.assertIn("/dev/null", joined)
            self.assertIn(str(fake.resolve()), joined)
            # state/ must not be bound or tmpfs-recreated (empty dir is still visible).
            self.assertNotIn(str(state.resolve()), joined)
            self.assertIn(f"--bind {root.resolve() / 'home'}", joined)
            self.assertIn(f"--bind {root.resolve() / 'workspaces'}", joined)
            bind_i = argv.index("--bind")
            null_i = argv.index("/dev/null")
            self.assertGreater(null_i, bind_i)


class TermHostLruTest(unittest.TestCase):
    def test_max_sessions_default_is_three(self) -> None:
        self.assertEqual(_MAX_SESSIONS_PER_OPERATOR, 3)

    def test_register_evicts_least_recently_active(self) -> None:
        host = TermHost(settings=MagicMock(), store=MagicMock())
        closed: list[int] = []

        def make_session(fd: int) -> TermSession:
            s = TermSession(
                operator_id="op_test",
                workspace="default",
                master_fd=fd,
                pid=1000 + fd,
                proc=None,
                cols=80,
                rows=24,
            )

            def _close() -> None:
                if s.closed:
                    return
                s.closed = True
                closed.append(fd)

            s.close = _close  # type: ignore[method-assign]
            return s

        # Register then pin activity timestamps (register itself calls touch()).
        s1 = make_session(11)
        s2 = make_session(12)
        s3 = make_session(13)
        host._register(s1)
        host._register(s2)
        host._register(s3)
        s1.last_activity_at = 1.0
        s2.last_activity_at = 2.0
        s3.last_activity_at = 3.0
        self.assertEqual(len(host._sessions), 3)
        self.assertEqual(closed, [])

        # 4th shell: s1 is LRU victim.
        s4 = make_session(14)
        host._register(s4)
        s4.last_activity_at = 4.0
        self.assertEqual(closed, [11])
        self.assertNotIn("11", host._sessions)
        self.assertIn("14", host._sessions)
        self.assertEqual(len(host._sessions), 3)

        # Keep s2 hot so s3 (next-oldest) is reclaimed next.
        s2.last_activity_at = 10.0
        s5 = make_session(15)
        host._register(s5)
        self.assertEqual(closed, [11, 13])
        self.assertNotIn("13", host._sessions)
        self.assertIn("12", host._sessions)
        self.assertIn("15", host._sessions)
        self.assertEqual(len(host._sessions), 3)


class TermBashrcTest(unittest.TestCase):
    """The rcfile loads the operator's own rc but keeps the deny stub in front."""

    def test_user_rc_runs_and_deny_bin_stays_first_on_path(self) -> None:
        import os
        import shutil
        import subprocess

        bash = shutil.which("bash")
        if not bash:
            self.skipTest("bash not available")
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            home = root / "home"
            home.mkdir()
            # A user rc that both adds a dir and shoves PATH around.
            (home / ".bashrc").write_text(
                'export AWB_USER_RC_RAN=1\nPATH="/user/bin:$PATH"\n', encoding="utf-8"
            )
            deny_bin = write_term_deny_bin(root / "state")
            rcfile = write_term_bashrc(root / "state")
            env = {
                "HOME": str(home),
                "PATH": f"{deny_bin}:/usr/bin:/bin",
                "TERM": "xterm-256color",
            }
            out = subprocess.run(
                [bash, "--rcfile", str(rcfile), "-i", "-c",
                 'printf "%s|%s" "${PATH%%:*}" "${AWB_USER_RC_RAN:-0}"'],
                capture_output=True, text=True, env=env, timeout=20,
            ).stdout
            first_path, user_rc_ran = out.split("|")
            self.assertEqual(first_path, str(deny_bin))
            self.assertEqual(user_rc_ran, "1")


if __name__ == "__main__":
    unittest.main()
