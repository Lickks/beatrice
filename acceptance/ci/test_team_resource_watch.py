from argparse import Namespace
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import URLError

from team_resource_queue import execute, RESERVATION
from team_resource_watch import Team, reconcile


class TeamStub:
    def __init__(self):
        self.issues = {}
        self.runs = {}
        self.rules = {}
        self.notices = {}
        self.delivered = []
        self.fail_delivery = False

    def add(self, task):
        self.issues[task] = dict(id=task, space_id="space", project_id="project", properties={},
                                 status_category="started", archived_at=None, revision=1, assignee_id="worker")
        self.rules[task] = [dict(mode="once", condition=dict(property_id="prop", value=task),
                                 enabled=True, last_run_id=None, employee_id="worker")]
        self.runs[task] = []

    def request(self, method, path, body=None, *, key=None):
        _, _, task, *tail = path.split("/")
        if not tail:
            if method == "PATCH":
                if self.fail_delivery:
                    raise URLError("offline")
                self.issues[task]["properties"].update(body["properties"])
                self.delivered.append(task)
            return self.issues[task]
        if tail == ["runs"]:
            return self.runs[task]
        if tail == ["wakeups"]:
            return self.rules[task]
        if method == "POST" and tail == ["comments"]:
            self.notices[key] = body["content"]
            return {}
        raise AssertionError((method, path))


class TeamAuthorizationTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "private" / "node-token"
        self.team = Team("https://beatrice.example", self.path)

    def test_login_and_refresh_use_official_endpoints(self):
        with patch("team_resource_watch.sys.stdin.isatty", return_value=True), \
             patch("team_resource_watch.getpass", return_value="test-password"), \
             patch.object(self.team, "_request", side_effect=[
                 {"node_token": "initial"}, {"space_id": "space"}, {"node_token": "renewed"},
             ]) as request:
            self.team.authorize("marcus", "project", "space")
            self.assertEqual(self.team.read_token(), "initial")
            self.team.refresh()
            self.assertEqual(self.team.read_token(), "renewed")
            request.assert_called_with("POST", "/auth/node-token", token="initial")

    def test_noninteractive_authorization_has_no_side_effect(self):
        with patch("team_resource_watch.sys.stdin.isatty", return_value=False), \
             patch.object(self.team, "_request") as request:
            with self.assertRaises(ValueError):
                self.team.authorize("marcus", "project", "space")
            request.assert_not_called()
        self.assertFalse(self.path.exists())


class ResourceRecoveryTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.config = Namespace(db=Path(temp.name) / "traffic.sqlite3", resource="desktop",
                                project="project", space="space", shared_property="prop", exclusive_property="prop")
        self.team = TeamStub()
        self.tasks = ["tiss_" + letter for letter in "ABCDEF"]
        self.now = 1000

    def change(self, action, task, *, run_id=None):
        result = execute(Namespace(action=action, resource=self.config.resource, db=self.config.db, issue=task,
                                   mode="shared" if self.config.resource == "lab" else "exclusive",
                                   version="same", ticket=task, run_id=run_id), now=self.now)
        return result["state"]

    def sweep(self, *, unlocked=True, probe=None):
        return reconcile(self.config, self.team, probe or (lambda mode: unlocked), now=self.now)

    def enroll_six(self):
        for task in self.tasks:
            self.team.add(task)
            self.change("enqueue", task)

    def test_six_cards_with_crash_before_finish_and_lost_delivery(self):
        self.enroll_six()
        a, b, c, *remaining = self.tasks
        self.change("claim", a, run_id="first")
        self.team.runs[a] = [dict(id="first", employee_id="worker", status="failed")]
        self.assertEqual(self.sweep(unlocked=False), [])
        self.assertEqual(self.change("status", a), "running")
        self.assertEqual(self.team.delivered, [])

        self.team.fail_delivery = True
        self.assertEqual(len(self.sweep()), 1)
        self.assertEqual(self.change("status", a), "absent")
        self.assertEqual(self.change("status", b), "reserved")

        self.team.fail_delivery = False
        self.assertEqual(self.sweep(), [])
        self.assertEqual(self.sweep(), [])
        self.assertEqual(self.team.delivered, [b])
        self.assertEqual(self.change("claim", b, run_id="second"), "running")
        with self.assertRaises(ValueError):
            self.change("claim", b, run_id="duplicate")

        # B releases the ticket then dies before it can send the notification.
        self.change("finish", b, run_id="second")
        self.assertEqual(self.sweep(), [])
        self.assertEqual(self.team.delivered, [b, c])
        for task in [c, *remaining]:
            self.change("claim", task)
            self.change("finish", task)
            self.assertEqual(self.sweep(), [])
        self.assertEqual(self.team.delivered, self.tasks[1:])

    @unittest.skipUnless(shutil.which("flock"), "requires flock")
    def test_crashed_lock_process_releases_only_next_of_six(self):
        self.enroll_six()
        a, b, *_ = self.tasks
        self.change("claim", a, run_id="first")
        self.team.runs[a] = [dict(id="first", employee_id="worker", status="failed")]
        lock = str(self.config.db.with_suffix(".lock"))
        with subprocess.Popen(["flock", "-F", lock, "sh", "-c", "echo ready; exec sleep 60"],
                              stdout=subprocess.PIPE, text=True) as holder:
            try:
                self.assertEqual(holder.stdout.readline().strip(), "ready")
                def probe(mode):
                    return subprocess.run(["flock", "-n", lock, "true"], check=False).returncode == 0
                self.assertEqual(self.sweep(probe=probe), [])
                self.assertEqual(self.team.delivered, [])
            finally:
                holder.kill()
                holder.wait(timeout=5)
        self.assertEqual(self.sweep(probe=probe), [])
        self.assertEqual(self.team.delivered, [b])

    def test_live_owner_and_platform_retry_keep_their_place(self):
        self.enroll_six()
        a, b, *_ = self.tasks
        self.change("claim", a, run_id="first")
        self.team.runs[a] = [dict(id="first", employee_id="worker", status="running")]
        self.assertEqual(self.sweep(), [])
        self.assertEqual(self.change("status", a), "running")
        self.change("finish", a, run_id="first")
        self.sweep()
        self.team.rules[b][0].update(enabled=False, last_run_id="wake")
        self.team.runs[b] = [
            dict(id="retry", employee_id="worker", status="queued", retry_of_run_id="wake"),
            dict(id="wake", employee_id="worker", status="failed"),
        ]
        self.now += RESERVATION
        self.assertEqual(self.sweep(), [])
        self.assertEqual(self.change("status", b), "reserved")
        self.assertEqual(self.team.delivered, [b])

    def test_six_shared_cards_recover_after_host_is_unavailable(self):
        self.config.resource = "lab"
        self.enroll_six()
        self.assertEqual(self.sweep(unlocked=False), [])
        self.assertEqual(self.team.delivered, [])
        self.now += RESERVATION + 30
        self.assertEqual(self.sweep(), [])
        self.assertEqual(self.team.delivered, self.tasks)
        for task in self.tasks:
            self.assertEqual(self.change("claim", task), "running")


if __name__ == "__main__":
    unittest.main()
