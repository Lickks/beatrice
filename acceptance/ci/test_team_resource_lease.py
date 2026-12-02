from argparse import Namespace
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import time
import unittest
from uuid import uuid4

from team_resource_lease import reserve, run
from team_resource_queue import execute
from team_resource_watch import report


@unittest.skipUnless(shutil.which("flock"), "requires Linux flock")
class ResourceLeaseTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.args = Namespace(db=self.root / "queue.sqlite3", resource="lab", project="project")
        self.now = int(time.time())
        self.probe = self.root / "lab-batch-probe"
        self.probe.write_text('#!/bin/sh\n[ "$1" = ready ] || exit 1\nflock -n "$3"\n')
        self.probe.chmod(0o700)

    def change(self, action, item, **fields):
        return execute(Namespace(action=action, db=self.args.db, resource="lab", batch=True,
                                 mode=item["mode"], version=item["version"], issue=item["issue"],
                                 ticket=item["ticket"], **fields), now=self.now)

    def enroll(self, mode, version="ready"):
        waiting = []
        for number in range(6):
            item = dict(issue=f"ITKA-{number}", ticket=uuid4().hex, mode=mode, version=version)
            self.assertEqual(self.change("enqueue", item)["state"], "waiting")
            waiting.append(item)
        self.now += 61
        return waiting

    def watch(self):
        return report(self.args, lambda mode: True, now=self.now, reserve_batch=reserve)

    def entry_result(self, name):
        return subprocess.run(["flock", "-n", str(self.root / name), "true"], check=False).returncode

    def run_item(self, item, command, **fields):
        run_id = "run-" + item["issue"]
        args = Namespace(db=self.args.db, ticket=item["ticket"], issue=item["issue"],
                         run_id=run_id, previous_ticket=None, previous_run=None, command=command)
        vars(args).update(fields)
        self.assertEqual(run(args), 0)
        self.change("finish", item, run_id=run_id)

    def test_six_desktop_tickets_stay_in_order_with_smoke_and_deploy(self):
        waiting = self.enroll("exclusive")
        for name in ("linux-desktop.lock", "lab.lock"):
            with subprocess.Popen(["flock", "-F", str(self.root / name), "sh", "-c", "echo held; exec sleep 30"],
                                  stdout=subprocess.PIPE, text=True) as incumbent:
                try:
                    self.assertEqual(incumbent.stdout.readline().strip(), "held")
                    self.assertIsNone(self.watch())
                finally:
                    incumbent.terminate()
                    incumbent.wait(timeout=5)
        for item in waiting:
            [ready] = self.watch()["eventPayload"]["reserved"]
            self.assertEqual((ready["issue"], ready["batch_state"]), (item["issue"], "ready"))
            for name in ("linux-desktop.lock", "lab.lock"):
                self.assertNotEqual(self.entry_result(name), 0)
            with self.assertRaisesRegex(ValueError, "持锁领取"):
                self.change("claim", item, run_id="unguarded")
            self.run_item(item, ["sh", "-ec", 'flock -n "$ACC_TEAM_LINUX_DESKTOP_FD"; flock -n "$ACC_TEAM_LAB_FD"'])
            self.now += 61
        self.assertIsNone(self.watch())
        self.assertEqual(self.entry_result("lab.lock"), 0)
        self.assertEqual(self.entry_result("linux-desktop.lock"), 0)

    def test_six_web_tickets_keep_shared_locks_and_allow_desktop_to_stay_free(self):
        self.probe.write_text('#!/bin/sh\nflock -s -n "$3"\n')
        waiting = self.enroll("shared")
        ready = self.watch()["eventPayload"]["reserved"]
        self.assertEqual([item["issue"] for item in ready], [item["issue"] for item in waiting])
        self.assertEqual(self.entry_result("linux-desktop.lock"), 0)
        for item in waiting:
            self.assertNotEqual(self.entry_result("lab.lock"), 0)
            self.run_item(item, ["sh", "-ec", 'flock -s -n "$ACC_TEAM_LAB_FD"'])
        self.assertEqual(self.entry_result("lab.lock"), 0)

    def test_recovery_does_not_take_over_an_old_shared_holder(self):
        old = dict(issue="ITKA-old", ticket=uuid4().hex, mode="exclusive", version="ready")
        execute(Namespace(action="enqueue", resource="lab", db=self.args.db, **old), now=self.now)
        self.change("claim", old, run_id="old-run")
        waiting = self.enroll("shared")
        lock = self.root / "lab.lock"
        with subprocess.Popen(["flock", "-s", "-F", str(lock), "sh", "-c", "echo held; exec sleep 30"],
                              stdout=subprocess.PIPE, text=True) as incumbent:
            try:
                self.assertEqual(incumbent.stdout.readline().strip(), "held")
                self.assertIsNone(self.watch())
            finally:
                incumbent.terminate()
                incumbent.wait(timeout=5)
        recovery = self.watch()["eventPayload"]["recovery"]
        self.assertEqual(recovery["next"]["ticket"], waiting[0]["ticket"])
        self.run_item(waiting[0], ["sh", "-ec", 'flock -n "$ACC_TEAM_LAB_FD"'],
                      previous_ticket=old["ticket"], previous_run="old-run")
        self.assertEqual(self.change("status", old)["state"], "absent")

    def test_unclaimed_lease_expires_and_passes_to_the_next_ticket(self):
        waiting = self.enroll("exclusive")
        with sqlite3.connect(self.args.db) as db:
            db.execute("UPDATE tickets SET wait_deadline = ? WHERE ticket = ?", (int(time.time()) + 2, waiting[0]["ticket"]))
        self.assertEqual(self.watch()["eventPayload"]["reserved"][0]["issue"], waiting[0]["issue"])
        deadline = time.monotonic() + 5
        while self.entry_result("lab.lock") and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertEqual(self.change("status", waiting[0])["state"], "absent")
        self.now += 61
        item = self.watch()["eventPayload"]["reserved"][0]
        self.assertEqual(item["issue"], waiting[1]["issue"])
        self.run_item(waiting[1], ["true"])

    def test_unmatched_batch_releases_both_locks_for_maintenance(self):
        self.enroll("exclusive", "different")
        [candidate] = self.watch()["eventPayload"]["reserved"]
        self.assertEqual(candidate["batch_state"], "needs_restore")
        self.assertEqual(self.entry_result("linux-desktop.lock"), 0)
        self.assertEqual(self.entry_result("lab.lock"), 0)


if __name__ == "__main__":
    unittest.main()
