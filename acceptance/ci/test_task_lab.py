import contextlib
import hashlib
import json
from io import StringIO
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import task_lab


class TaskLabTest(unittest.TestCase):
    def test_wait_for_real_capacity_retries_before_entering_the_job(self):
        events = []

        @contextlib.contextmanager
        def reserve(*_args):
            events.append("try")
            if len(events) == 1:
                raise task_lab.Busy("capacity")
            yield "held"

        with patch.object(task_lab, "reserve", side_effect=reserve), patch.object(task_lab.time, "sleep"):
            with task_lab.reserve_when_ready(Path("."), "T-1", False, None, 60) as lock:
                self.assertEqual(lock, "held")
                events.append("job")
        self.assertEqual(events, ["try", "try", "job"])

    def test_peer_window_uses_the_same_lease_and_only_exposes_task_network(self):
        with tempfile.TemporaryDirectory() as directory:
            lab = task_lab.Lab(Path(directory), "task-7", "a" * 40)
            peer = {
                "Config": {"Labels": {task_lab.RESOURCE_LABEL: lab.name}},
                "NetworkSettings": {"Networks": {lab.name: {"IPAddress": "192.168.12.3"}}},
            }
            info = subprocess.CompletedProcess([], 0, json.dumps([peer]), "")
            with patch.object(task_lab, "command", side_effect=[None, info, None]) as run:
                address = task_lab.desktop_peer(lab.sha, lab, {}, (8,))
            self.assertEqual(address, "http://192.168.12.3:9333")
            self.assertEqual(run.call_args_list[0].kwargs["pass_fds"], (8,))
            self.assertEqual(run.call_args_list[0].kwargs["env"]["ACC_TASK_LAB_PEER"], "1")
            self.assertEqual(run.call_args_list[2].args[-1], "192.168.12.3")
            peer["Config"]["Labels"] = {}
            mismatch = subprocess.CompletedProcess([], 0, json.dumps([peer]), "")
            with patch.object(task_lab, "command", side_effect=[None, mismatch]) as run:
                with self.assertRaisesRegex(RuntimeError, "对照窗口不属于"):
                    task_lab.desktop_peer(lab.sha, lab, {}, (8,))
            self.assertEqual(run.call_count, 2)

    def test_model_bootstrap_uses_only_the_shared_test_gateway(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)
            env_file = source / "deploy/docker/.env.lab"
            env_file.parent.mkdir(parents=True)
            env_file.write_text("ANTHROPIC_BASE_URL=http://test-model:3000\n"
                                "ANTHROPIC_API_KEY='test-key'\nAWB_ADMIN_TOKEN=do-not-copy\n")
            settings = {
                "base_url": task_lab.SHARED_MODEL_URL,
                "fingerprint": hashlib.sha256(b"test-key").hexdigest()[:12],
                "engines": {"claude": "gateway", "codex": "gateway"},
                "model_overrides": {
                    "claude": {task_lab.TEST_MODEL: {"context_window": 128_000}, "other-model": {"manual": True}},
                    "codex": {"other-model": {"manual": True}},
                },
            }
            result = subprocess.CompletedProcess([], 0, json.dumps(settings), "")
            upstream_fingerprint = subprocess.CompletedProcess(
                [], 0, hashlib.sha256(b"http://test-model:3000").hexdigest(), "",
            )
            with patch.object(task_lab, "command", side_effect=[result, upstream_fingerprint, result]):
                upstream, config = task_lab.shared_model_config(source)
                self.assertEqual(upstream, "http://test-model:3000")
                self.assertEqual(config, {
                    "gateway_base_url": task_lab.TASK_MODEL_URL,
                    "gateway_api_key": "test-key",
                    "auth_mode": "gateway", "codex_auth_mode": "gateway",
                    "model_overrides": {
                        "claude": {task_lab.TEST_MODEL: {"context_window": 128_000}}, "codex": {},
                    },
                })
                env_file.write_text("ANTHROPIC_API_KEY=outdated-key\n")
                with self.assertRaisesRegex(RuntimeError, "部署密钥与生效模型配置不一致"):
                    task_lab.shared_model_config(source)

    def test_only_the_task_model_relay_joins_its_egress_network(self):
        with tempfile.TemporaryDirectory() as directory:
            lab = task_lab.Lab(Path(directory), "task-7", "a" * 40)
            proxy = lab.root / "fake_model.py"
            proxy.touch()
            completed = subprocess.CompletedProcess([], 0, "", "")
            with patch.object(task_lab, "command", return_value=completed) as run, \
                    patch.object(lab, "start") as start, patch.object(lab, "exec", return_value=completed) as cp:
                lab.setup_models("http://test-model:3000", {"gateway_api_key": "shared-key"})
            self.assertEqual(run.call_args_list[0].args,
                             ("docker", "cp", task_lab.SHARED_MODEL + ":/app/fake_model.py", str(proxy)))
            self.assertEqual(run.call_args_list[2].args, (
                "docker", "network", "connect", lab.container("model-egress"), lab.container("model-gateway"),
            ))
            role, image, env = start.call_args.args[:3]
            self.assertEqual((role, image), ("model-gateway", task_lab.MODEL_RELAY_IMAGE))
            self.assertEqual(env["FAKE_MODEL_UPSTREAM"], "http://test-model:3000")
            self.assertEqual(env["UPSTREAM_MODEL_KEY"], "shared-key")
            self.assertNotEqual(env["TASK_MODEL_KEY"], "shared-key")
            self.assertEqual(json.loads(cp.call_args.kwargs["input"])["gateway_api_key"], env["TASK_MODEL_KEY"])

    def test_desktop_requests_read_multiple_rounds_until_close(self):
        sha = "a" * 40
        changes = [
            {"sha": sha, "cases": []},
            {"sha": "b" * 40, "cases": ["acceptance/desktop/zz-login.test.mjs"]},
            {"close": True},
        ]
        with tempfile.TemporaryFile() as requests:
            requests.write(b"".join((json.dumps(item) + "\n").encode() for item in changes))
            requests.seek(0)
            self.assertEqual(list(task_lab.desktop_requests(requests.fileno())), [
                (sha, ["--check-window"]),
                ("b" * 40, ["acceptance/desktop/zz-login.test.mjs"]),
            ])

    def test_desktop_requests_reject_paths_outside_desktop_cases(self):
        with tempfile.TemporaryFile() as requests:
            requests.write((json.dumps({"sha": "a" * 40, "cases": ["../case.test.mjs"]}) + "\n").encode())
            requests.seek(0)
            with self.assertRaisesRegex(ValueError, "路径不符合"):
                next(task_lab.desktop_requests(requests.fileno()))

    def test_empty_web_stdin_fails_before_provisioning(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(Path, "home", return_value=Path(directory)), \
                patch.object(task_lab.sys, "stdin", StringIO(" ")), patch.object(task_lab.signal, "signal"), \
                patch.object(task_lab, "command") as run:
            self.assertEqual(task_lab.main(["task-7", "a" * 40, "--web", "-"]), 1)
        run.assert_not_called()

    def test_slots_are_task_scoped_and_desktop_waits(self):
        with tempfile.TemporaryDirectory() as directory:
            locks = Path(directory)
            with contextlib.ExitStack() as active:
                for index in range(task_lab.SLOT_COUNT):
                    active.enter_context(task_lab.reserve(locks, str(index), False))
                with self.assertRaisesRegex(task_lab.Busy, "同一任务"):
                    with task_lab.reserve(locks, "0", False):
                        self.fail("同一任务应排队")
                with self.assertRaisesRegex(task_lab.Busy, "名额"):
                    with task_lab.reserve(locks, "extra", False):
                        self.fail("满员应排队")
                with self.assertRaisesRegex(task_lab.Busy, "桌面"):
                    with task_lab.reserve(locks, "desktop", True):
                        self.fail("桌面编译应等其他独立 lab 退出")
            with task_lab.reserve(locks, "desktop", True):
                with self.assertRaises(task_lab.Busy):
                    with task_lab.reserve(locks, "new-web", False):
                        self.fail("桌面编译期间网页应排队")

    def test_cleanup_removes_only_resources_with_run_label(self):
        calls = []

        def docker(*args, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(args, 0, "owned\n", "")

        with patch.object(task_lab, "command", side_effect=docker):
            task_lab.cleanup("beatrice-task-0123456789abcdef")
        label = "label=beatrice.task-lab.run=beatrice-task-0123456789abcdef"
        self.assertTrue(all(label in args for args in calls[::2]))
        self.assertEqual(calls[1::2], [
            ("docker", "rm", "-fv", "owned"),
            ("docker", "network", "rm", "owned"),
            ("docker", "volume", "rm", "owned"),
        ])

    def test_recovery_skips_live_or_unrecognized_runs(self):
        live = "beatrice-task-0123456789abcdef"
        dead = "beatrice-task-123456789abcdef0"
        with tempfile.TemporaryDirectory() as directory:
            locks = Path(directory)
            (locks / f"{dead}.lock").touch()
            with (locks / f"{live}.lock").open("w") as owner:
                task_lab.fcntl.flock(owner, task_lab.fcntl.LOCK_EX)
                listed = subprocess.CompletedProcess([], 0, f"{live}\n{dead}\nbeatrice-lab\n", "")
                with patch.object(task_lab, "command", return_value=listed), patch.object(task_lab, "cleanup") as clean:
                    task_lab.recover_abandoned_labs(locks)
                clean.assert_called_once_with(dead)


if __name__ == "__main__":
    unittest.main()
