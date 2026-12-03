import argparse
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import task_desktop_job as jobs
from team_resource_queue import execute
from team_resource_watch import event_key


class DesktopWorkflowTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.db = self.root / "queue.sqlite3"
        self.ticket = "0" * 32
        self.job = self.root / self.ticket
        self.job.mkdir()
        self.request = {"managed": True, "ticket": self.ticket, "task": "T-1", "sha": "a" * 40,
                        "owner": "desktop-test", "run_id": "run-1", "case": ["D-1", "D-2", "D-3"]}
        jobs.write_json(self.job / "request.json", self.request)
        self.row = {"ticket": self.ticket, "issue": "T-1", "version": "a" * 40}

    def test_gate_keeps_waiting_job_out_of_dispatch_then_host_uses_same_id(self):
        jobs.write_json(self.job / "gate.json", {"waiting_for": "second login"})
        self.assertEqual(jobs.read_status(self.job, False)["status"], "waiting_for_prerequisites")
        envelope = {"eventPayload": {"reserved": [self.row], "recovery": None}}
        with patch.object(jobs, "dispatch") as dispatch:
            self.assertFalse(jobs.dispatch_reserved(envelope, self.root))
            dispatch.assert_not_called()
            jobs.write_json(self.job / "gate.json", {"prerequisites": "two logins verified"})
            envelope["eventPayload"]["reserved"] = [self.row]
            self.assertFalse(jobs.dispatch_reserved(envelope, self.root))
            dispatch.assert_called_once_with(self.job)
        with patch.object(jobs, "start_worker", side_effect=lambda *_: jobs.write_json(
            self.job / "started.json", {"time": 1}
        )) as start:
            jobs.dispatch(self.job)
            jobs.dispatch(self.job)
            self.assertEqual(start.call_count, 1)

    def test_status_preserves_passed_steps_and_reports_missing_evidence(self):
        (self.job / "run.log").write_text(f"证据目录 {self.root}\n")
        (self.root / "report.xml").write_text(
            '<testsuites><testcase name="D-1 pass"/><testcase name="D-2 failed"><failure/></testcase>'
            '<testcase name="D-3 omitted"><skipped/></testcase></testsuites>'
        )
        jobs.write_json(self.job / "result.json", {"exit_code": 1})
        view = jobs.read_status(self.job, False)
        self.assertEqual(view["passed"], ["D-1"])
        self.assertEqual(view["remaining"], ["D-2", "D-3"])
        [receipt] = list(jobs.completed_jobs(self.root))
        self.assertEqual(receipt["remaining"], ["D-2", "D-3"])
        self.assertEqual(receipt["run_id"], "run-1")
        self.assertNotIn("log", receipt)
        envelope = {"project": "project", "resource": "lab", "job_result": receipt, "observed_at": 1}
        self.assertEqual(event_key(envelope), event_key({**envelope, "observed_at": 2}))
        self.assertNotEqual(event_key(envelope), event_key({**envelope, "job_result": {**receipt, "id": "a" * 32}}))

    def test_reconcile_releases_only_a_dead_managed_owner(self):
        item = argparse.Namespace(action="enqueue", resource="lab", db=self.db,
                                  issue=self.request["task"], ticket=self.ticket,
                                  mode="exclusive", version=self.request["sha"], task_desktop=True)
        execute(item)
        import sqlite3
        with sqlite3.connect(self.db) as queue:
            queue.execute("UPDATE tickets SET state='running',run_id=? WHERE ticket=?",
                          (self.request["run_id"], self.ticket))
        jobs.reconcile_jobs(self.db, self.root)
        result = json.loads((self.job / "result.json").read_text())
        self.assertTrue(result["interrupted"])
        item.action = "status"
        self.assertEqual(execute(item)["state"], "absent")


if __name__ == "__main__":
    unittest.main()
