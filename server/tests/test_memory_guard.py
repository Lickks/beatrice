#!/usr/bin/env python3
"""节点内存保护：用假的 /proc 驱动，不碰真进程。"""

from __future__ import annotations

import json
import logging
import signal
import sys
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node import memory_guard as mg  # noqa: E402

GIB_KB = 1024 * 1024


def write_system(proc: Path, *, total_kb=16 * GIB_KB, available_kb=GIB_KB, psi_full=30.0, oom_kill=5) -> None:
    (proc / "pressure").mkdir(parents=True, exist_ok=True)
    (proc / "meminfo").write_text(
        f"MemTotal: {total_kb} kB\nMemAvailable: {available_kb} kB\nSwapTotal: {4 * GIB_KB} kB\nSwapFree: {GIB_KB} kB\n"
    )
    full = f"some avg10=1.00 avg60=1.00 avg300=1.00 total=1\nfull avg10=0.00 avg60={psi_full} avg300=0.00 total=1\n"
    (proc / "pressure" / "memory").write_text(full)
    (proc / "pressure" / "io").write_text(full)
    (proc / "vmstat").write_text(f"pswpin 1\noom_kill {oom_kill}\n")


def write_process(proc: Path, pid: int, *, uid=30004, rss_kb=0, swap_kb=0, argv=("node", "tsc"), name="node") -> None:
    entry = proc / str(pid)
    entry.mkdir(parents=True)
    (entry / "status").write_text(
        f"Name:\t{name}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\nVmRSS:\t{rss_kb} kB\nVmSwap:\t{swap_kb} kB\n"
    )
    (entry / "cmdline").write_text("\0".join(argv) + "\0")


def make_guard(tmp_path: Path, proc: Path, *, enabled=True) -> tuple[mg.MemoryGuard, list[tuple[int, int]]]:
    killed: list[tuple[int, int]] = []
    guard = mg.MemoryGuard(
        tmp_path, enabled=enabled, uid_min=30003, uid_max=39999, proc_root=proc,
        kill=lambda pid, sig: killed.append((pid, sig)),
    )
    return guard, killed


@pytest.fixture
def proc(tmp_path: Path) -> Path:
    root = tmp_path / "proc"
    write_system(root)
    return root


@pytest.fixture(autouse=True)
def propagate_guard_logs(caplog: pytest.LogCaptureFixture) -> None:
    mg.log.propagate = True
    caplog.set_level(logging.INFO, logger=mg.log.name)


@pytest.mark.parametrize(
    ("available_kb", "psi_full", "expected"),
    [
        (GIB_KB, 30.0, True),
        (6 * GIB_KB, 30.0, False),  # 可用内存还够：换页压力不是内存耗尽造成的
        (GIB_KB, 5.0, False),  # 内存紧但没卡住：缓存用得满很正常
    ],
)
def test_under_pressure_needs_low_memory_and_stall(proc, available_kb, psi_full, expected):
    write_system(proc, available_kb=available_kb, psi_full=psi_full)
    assert mg.under_pressure(mg.read_sample(proc)) is expected


def test_no_psi_never_counts_as_pressure(proc):
    (proc / "pressure" / "memory").unlink()
    assert mg.under_pressure(mg.read_sample(proc)) is False


def test_victim_is_largest_tool_process_counting_swap(proc):
    write_process(proc, 10, rss_kb=2 * GIB_KB)
    write_process(proc, 11, rss_kb=GIB_KB, swap_kb=3 * GIB_KB)
    assert mg.find_victim(proc, uid_min=30003, uid_max=39999).pid == 11


@pytest.mark.parametrize(
    "process",
    [
        {"uid": 0},  # Node 自己和容器里的 root 进程
        {"argv": ("/usr/local/bin/node", "/opt/awb/cc-mgr/cc-mgr.mjs", "daemon")},
        {"argv": ("/data/engine-runtimes/claude/current/node_modules/.bin/claude", "--output-format")},
        {"argv": ("/opt/awb/codex/codex", "exec")},
        {"argv": ("codex", "app-server", "--listen", "unix:///x.sock")},
    ],
)
def test_node_and_engines_are_never_victims(proc, process):
    write_process(proc, 10, rss_kb=8 * GIB_KB, **process)
    assert mg.find_victim(proc, uid_min=30003, uid_max=39999) is None


def test_configured_engine_binary_is_protected(proc):
    write_process(proc, 10, rss_kb=8 * GIB_KB, argv=("/usr/local/bin/claude", "--print"))
    victim = mg.find_victim(
        proc, uid_min=30003, uid_max=39999, engine_paths=(*mg.ENGINE_PATHS, "/usr/local/bin/claude")
    )
    assert victim is None


def test_small_processes_are_left_alone(proc):
    write_process(proc, 10, rss_kb=GIB_KB - 1)
    assert mg.find_victim(proc, uid_min=30003, uid_max=39999) is None


def test_engine_named_only_in_arguments_can_still_be_stopped(proc):
    write_process(proc, 10, rss_kb=8 * GIB_KB, argv=("node", "vitest", "run", "/opt/awb/cc-mgr/x.test.ts"))
    assert mg.find_victim(proc, uid_min=30003, uid_max=39999).pid == 10


def test_tick_kills_once_during_cooldown(tmp_path, proc, caplog):
    write_process(proc, 10, rss_kb=6 * GIB_KB, argv=("node", "/w/node_modules/.bin/tsc", "--project", "secret-arg"))
    write_process(proc, 11, rss_kb=5 * GIB_KB)
    guard, killed = make_guard(tmp_path, proc)

    guard.tick()
    guard.tick()

    assert killed == [(10, signal.SIGKILL)]
    assert "killed pid=10 uid=30004 node tsc" in caplog.text
    assert "oom_kill=5" in caplog.text
    assert "secret-arg" not in caplog.text


def test_disabled_guard_only_records(tmp_path, proc, caplog):
    write_process(proc, 10, rss_kb=6 * GIB_KB)
    guard, killed = make_guard(tmp_path, proc, enabled=False)

    guard.tick()

    assert killed == []
    assert "would kill pid=10" in caplog.text


def test_no_candidate_is_logged_without_killing(tmp_path, proc, caplog):
    guard, killed = make_guard(tmp_path, proc)
    guard.tick()
    assert killed == []
    assert "no process to stop" in caplog.text


def test_process_gone_before_kill_does_not_raise(tmp_path, proc):
    write_process(proc, 10, rss_kb=6 * GIB_KB)
    guard, _ = make_guard(tmp_path, proc)

    def gone(pid, sig):
        raise ProcessLookupError

    guard.kill = gone
    guard.tick()
    assert guard.state_path.exists()


def test_clean_stop_leaves_nothing_to_report(tmp_path, proc, caplog):
    guard, _ = make_guard(tmp_path, proc)
    guard.start()
    guard.stop()

    assert not guard.state_path.exists()
    make_guard(tmp_path, proc)[0].report_previous_run()
    assert "did not shut down cleanly" not in caplog.text


def test_abnormal_exit_is_reported_on_next_start(tmp_path, proc, caplog):
    write_system(proc, psi_full=1.0, oom_kill=5)
    dead, _ = make_guard(tmp_path, proc)
    dead.tick()  # 只采样、没收尾，等于进程被硬杀
    dead.fatal_path.write_text("Fatal Python error: Segmentation fault\n")
    write_system(proc, psi_full=1.0, oom_kill=8)

    next_run, _ = make_guard(tmp_path, proc)
    next_run.start()
    next_run.stop()

    assert "did not shut down cleanly" in caplog.text
    assert "oom_kill since then=3" in caplog.text
    assert "Segmentation fault" in caplog.text
    assert next_run.fatal_path.read_text() == ""


def test_corrupt_state_does_not_block_start(tmp_path, proc, caplog):
    guard, _ = make_guard(tmp_path, proc)
    guard.state_path.write_text("{broken")

    guard.start()
    guard.stop()

    assert "failed to read previous run state" in caplog.text


def test_samples_keep_only_recent_window(tmp_path, proc):
    write_system(proc, psi_full=1.0)
    guard, _ = make_guard(tmp_path, proc)
    for _ in range(mg.KEPT_SAMPLES + 5):
        guard.tick()
    assert len(json.loads(guard.state_path.read_text())["samples"]) == mg.KEPT_SAMPLES


def test_missing_psi_is_announced(tmp_path, proc, caplog):
    (proc / "pressure" / "memory").unlink()
    guard, _ = make_guard(tmp_path, proc)
    guard.start()
    guard.stop()
    assert "kernel PSI unavailable" in caplog.text
