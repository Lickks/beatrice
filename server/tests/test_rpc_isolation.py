"""SSH RPCs must not be able to starve the default thread pool.

``_dispatch_rpc`` routes ``ssh_*`` methods to a dedicated bounded executor;
everything else stays on the default thread pool. These tests drive the seam
directly with a fake router and no MySQL / SSH dependency.
"""

from __future__ import annotations

import asyncio
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from awb_node.app import _dispatch_rpc, _is_ssh_rpc_method


def test_ssh_method_prefix_predicate() -> None:
    assert _is_ssh_rpc_method("ssh_fs_tree") is True
    assert _is_ssh_rpc_method("ssh_host_list") is True
    assert _is_ssh_rpc_method("ssh_target_get") is True
    assert _is_ssh_rpc_method("fs_list") is False
    assert _is_ssh_rpc_method("workspace_exec") is False


def test_blocked_ssh_calls_do_not_stall_non_ssh_rpc() -> None:
    """Saturate the SSH executor, then prove a normal RPC still resolves."""
    release = threading.Event()
    ssh_started = threading.Event()

    class FakeRouter:
        def dispatch(self, ctx: object, method: str, params: object) -> object:
            if method.startswith("ssh_"):
                ssh_started.set()
                # Block until the test releases it, standing in for a slow
                # remote op whose per-op budget has not expired yet.
                release.wait(timeout=30)
                return {"method": method}
            return {"method": method, "marker": "non-ssh"}

    async def scenario() -> dict[str, object]:
        executor = ThreadPoolExecutor(max_workers=1)
        try:
            ssh_calls = [
                asyncio.create_task(
                    _dispatch_rpc(
                        FakeRouter(), object(), "ssh_fs_tree", {}, ssh_executor=executor
                    )
                )
                for _ in range(2)
            ]
            # Wait until the executor is definitely occupied by an ssh call.
            for _ in range(200):
                if ssh_started.is_set():
                    break
                await asyncio.sleep(0.01)
            assert ssh_started.is_set(), "ssh call never reached the executor"

            started = time.monotonic()
            non_ssh = await asyncio.wait_for(
                _dispatch_rpc(
                    FakeRouter(), object(), "whoami", {}, ssh_executor=executor
                ),
                timeout=3.0,
            )
            elapsed = time.monotonic() - started
            assert non_ssh == {"method": "whoami", "marker": "non-ssh"}
            # The executor worker is still blocked; a non-SSH RPC must not
            # queue behind it.
            assert not release.is_set()
            assert elapsed < 1.0, f"non-SSH RPC stalled {elapsed:.2f}s behind SSH load"

            release.set()
            done = await asyncio.gather(*ssh_calls)
            assert done == [{"method": "ssh_fs_tree"}, {"method": "ssh_fs_tree"}]
            return {"non_ssh_elapsed": elapsed}
        finally:
            release.set()
            executor.shutdown(wait=True, cancel_futures=True)

    result = asyncio.run(scenario())
    assert result["non_ssh_elapsed"] < 1.0
