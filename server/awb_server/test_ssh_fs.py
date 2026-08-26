"""Remote filesystem RPCs forward to the SSH helper without reshaping args."""

from __future__ import annotations

import unittest
from types import SimpleNamespace

from awb_server.rpc import RpcError, RpcRouter
from awb_server.store import AuthContext


class SshFsForwardingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.operator = SimpleNamespace(
            id="brady",
            name="brady",
            personal_root="/data/operators/brady",
            home_dir="/data/operators/brady/home",
            unix_user="awb_brady",
            unix_uid=30003,
            unix_gid=30003,
        )
        self.ctx = AuthContext(kind="operator", operator=self.operator)
        self.router = RpcRouter(store=None)
        self.calls: list[tuple[str, dict]] = []

        def fake_call(_ctx, method, args=None):
            self.calls.append((method, dict(args or {})))
            return {"ok": True}

        self.router._ssh_call = fake_call  # type: ignore[method-assign]

    def test_list_forwards_host_and_path(self) -> None:
        self.router.ssh_fs_list(self.ctx, {"host": "web-1", "path": "/srv/app"})
        self.assertEqual(self.calls, [("fs_list", {"host": "web-1", "path": "/srv/app"})])

    def test_tilde_expands_via_remote_home(self) -> None:
        def fake_call(_ctx, method, args=None):
            self.calls.append((method, dict(args or {})))
            if method == "exec":
                return {"stdout": "/home/deploy\n"}
            return {"ok": True}

        self.router._ssh_call = fake_call  # type: ignore[method-assign]
        self.router.ssh_fs_list(self.ctx, {"host": "web-1", "path": "~"})
        self.assertEqual(
            self.calls,
            [
                ("exec", {"host": "web-1", "command": 'printf %s "$HOME"'}),
                ("fs_list", {"host": "web-1", "path": "/home/deploy"}),
            ],
        )

    def test_home_relative_path_is_joined(self) -> None:
        def fake_call(_ctx, method, args=None):
            self.calls.append((method, dict(args or {})))
            if method == "exec":
                return {"stdout": "/home/deploy"}
            return {"ok": True}

        self.router._ssh_call = fake_call  # type: ignore[method-assign]
        self.router.ssh_fs_stat(self.ctx, {"host": "web-1", "path": "~/src"})
        self.assertEqual(self.calls[-1], ("fs_stat", {"host": "web-1", "path": "/home/deploy/src"}))

    def test_relative_path_is_rejected(self) -> None:
        with self.assertRaises(RpcError) as raised:
            self.router.ssh_fs_list(self.ctx, {"host": "web-1", "path": "srv/app"})
        self.assertEqual(raised.exception.code, "bad_params")
        self.assertEqual(self.calls, [])

    def test_tree_forwards_caps(self) -> None:
        self.router.ssh_fs_tree(
            self.ctx, {"host": "web-1", "path": "/srv/app", "cap": 500, "max_depth": 4}
        )
        self.assertEqual(
            self.calls[0][1], {"host": "web-1", "path": "/srv/app", "cap": 500, "max_depth": 4}
        )

    def test_omitted_options_are_not_forwarded_as_null(self) -> None:
        """The helper applies its own defaults; a null would override them."""
        self.router.ssh_fs_tree(self.ctx, {"host": "web-1", "path": "/srv/app"})
        self.assertEqual(self.calls[0][1], {"host": "web-1", "path": "/srv/app"})

    def test_unknown_keys_are_dropped(self) -> None:
        self.router.ssh_fs_read(
            self.ctx, {"host": "web-1", "path": "/etc/hosts", "command": "rm -rf /"}
        )
        self.assertEqual(self.calls[0][1], {"host": "web-1", "path": "/etc/hosts"})

    def test_write_forwards_content(self) -> None:
        self.router.ssh_fs_write(self.ctx, {"host": "web-1", "path": "/a", "content": "hi"})
        self.assertEqual(self.calls[0], ("fs_write", {"host": "web-1", "path": "/a", "content": "hi"}))

    def test_grep_forwards_pattern(self) -> None:
        self.router.ssh_fs_grep(
            self.ctx, {"host": "web-1", "path": "/srv", "pattern": "boom", "max_matches": 10}
        )
        self.assertEqual(
            self.calls[0][1],
            {"host": "web-1", "path": "/srv", "pattern": "boom", "max_matches": 10},
        )

    def test_host_is_required(self) -> None:
        for method in (
            self.router.ssh_fs_list,
            self.router.ssh_fs_tree,
            self.router.ssh_fs_stat,
            self.router.ssh_fs_read,
            self.router.ssh_fs_read_chunk,
            self.router.ssh_fs_write,
            self.router.ssh_fs_grep,
        ):
            with self.assertRaises(RpcError) as raised:
                method(self.ctx, {"path": "/srv/app"})
            self.assertEqual(raised.exception.code, "bad_params")
        self.assertEqual(self.calls, [])

    def test_read_chunk_forwards_offset_and_length(self) -> None:
        self.router.ssh_fs_read_chunk(
            self.ctx, {"host": "web-1", "path": "/srv/app/a.png", "offset": 0, "length": 1024}
        )
        self.assertEqual(
            self.calls,
            [
                (
                    "fs_read_chunk",
                    {"host": "web-1", "path": "/srv/app/a.png", "offset": 0, "length": 1024},
                )
            ],
        )

    def test_every_fs_method_is_dispatchable(self) -> None:
        for name in (
            "ssh_fs_list",
            "ssh_fs_tree",
            "ssh_fs_stat",
            "ssh_fs_read",
            "ssh_fs_read_chunk",
            "ssh_fs_write",
            "ssh_fs_grep",
        ):
            self.assertIn(name, self.router._methods)


if __name__ == "__main__":
    unittest.main()
