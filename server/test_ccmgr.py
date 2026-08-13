#!/usr/bin/env python3
"""Unit tests for cc-mgr hosting (no daemon spawn when unavailable)."""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

_SERVER = Path(__file__).resolve().parent
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.ccmgr import CcMgrHost  # noqa: E402
from awb_server.config import Settings  # noqa: E402


def make_host(data_dir: Path, *, bundle: Path | None = None, enabled: bool = True) -> CcMgrHost:
    settings = Settings(
        data_dir=data_dir,
        cc_mgr_bundle=bundle,
        cc_mgr_node="node",
        cc_mgr_enabled=enabled,
    )
    return CcMgrHost(settings)


def test_disabled_when_no_bundle() -> None:
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td), bundle=None)
        assert host.enabled is False
        assert host.status()["enabled"] is False


def test_disabled_when_explicitly_off() -> None:
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td), bundle=Path(td) / "cc-mgr.mjs", enabled=False)
        assert host.enabled is False


def test_enabled_when_bundle_present_and_unix_sockets() -> None:
    with tempfile.TemporaryDirectory() as td:
        bundle = Path(td) / "cc-mgr.mjs"
        bundle.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        host = make_host(Path(td), bundle=bundle)
        # Only assert capability on POSIX (unix sockets); on Windows the host
        # intentionally reports disabled even with a bundle present.
        import os

        if os.name == "posix":
            assert host.enabled is True
        else:
            assert host.enabled is False


def test_socket_and_log_paths_scoped_by_operator() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        host = make_host(root, bundle=root / "cc-mgr.mjs")
        assert host.socket_path("alice") == root / "ccmgr" / "alice.sock"
        assert host.socket_path("bob") == root / "ccmgr" / "bob.sock"
        assert host.socket_path("alice") != host.socket_path("bob")
        assert host.log_path("alice") == root / "ccmgr-logs" / "alice.log"


def test_ensure_daemon_raises_when_disabled() -> None:
    with tempfile.TemporaryDirectory() as td:
        host = make_host(Path(td), bundle=None)
        try:
            host.ensure_daemon("alice")
        except Exception as e:  # noqa: BLE001
            assert getattr(e, "code", "") == "ccmgr_disabled"
        else:
            raise AssertionError("expected ccmgr_disabled")


def main() -> int:
    test_disabled_when_no_bundle()
    test_disabled_when_explicitly_off()
    test_enabled_when_bundle_present_and_unix_sockets()
    test_socket_and_log_paths_scoped_by_operator()
    test_ensure_daemon_raises_when_disabled()
    print("CCMGR_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
