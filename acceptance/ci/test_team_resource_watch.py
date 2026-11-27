from argparse import Namespace
import hashlib
import hmac
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import MagicMock

from team_resource_queue import RESERVATION, WAIT_LIMIT, execute
from team_resource_watch import deliver, report


class ResourceRecoveryTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.args = Namespace(db=Path(temp.name) / "queue.sqlite3", resource="desktop", project="project")
        self.now = 1000

    def change(self, action, task, *, run_id=None, **fields):
        return execute(Namespace(action=action, resource=self.args.resource, db=self.args.db, issue=task,
                                 mode="shared" if self.args.resource == "lab" else "exclusive", version="same",
                                 ticket=task, run_id=run_id, **fields), now=self.now)

    def poll(self, probe=lambda mode: True):
        envelope = report(self.args, probe, now=self.now)
        return envelope["eventPayload"] if envelope else None

    def enroll(self):
        for task in "ABCDEF":
            self.change("enqueue", task)

    @unittest.skipUnless(shutil.which("flock"), "requires flock")
    def test_lock_process_crash_reports_only_next_of_six(self):
        self.enroll()
        self.change("claim", "A", run_id="run-a")
        self.now += 61
        lock = str(self.args.db.with_suffix(".lock"))

        def probe(mode):
            return subprocess.run(["flock", "-n", lock, "true"], check=False).returncode == 0

        with subprocess.Popen(["flock", "-F", lock, "sh", "-c", "echo ready; exec sleep 60"],
                              stdout=subprocess.PIPE, text=True) as holder:
            try:
                self.assertEqual(holder.stdout.readline().strip(), "ready")
                self.assertIsNone(self.poll(probe))
            finally:
                holder.kill()
                holder.wait(timeout=5)
        recover = self.poll(probe)["recovery"]
        self.assertEqual(recover["next"]["issue"], "B")
        self.assertEqual(recover["previous"]["run_id"], "run-a")
        self.assertEqual(self.change("status", "A")["state"], "running")
        with self.assertRaises(ValueError):
            self.change("recover-claim", "C", run_id="run-c", previous_ticket="A", previous_run="run-a")
        result = self.change("recover-claim", "B", run_id="run-b", previous_ticket="A", previous_run="run-a")
        self.assertEqual(result["state"], "running")
        self.assertEqual(result["ready"], [])
        with self.assertRaises(ValueError):
            self.change("recover-claim", "B", run_id="duplicate", previous_ticket="A", previous_run="run-a")

    def test_missed_finish_notification_reports_queue_head(self):
        self.enroll()
        self.change("claim", "A", run_id="run-a")
        self.change("finish", "A", run_id="run-a")
        self.assertIsNone(self.poll())
        self.now += 61
        self.assertEqual([row["issue"] for row in self.poll()["reserved"]], ["B"])

    def test_expired_grant_resends_same_ticket_in_place(self):
        self.enroll()
        self.now += RESERVATION
        self.assertIsNone(self.poll(lambda mode: False))
        grant, = self.poll()["reserved"]
        self.assertEqual((grant["ticket"], grant["deadline"]), ("A", self.now + RESERVATION))
        self.change("claim", "A", run_id="run-a")
        self.assertEqual([row["issue"] for row in self.change("finish", "A", run_id="run-a")["ready"]], ["B"])

    def test_expired_wait_releases_grant_to_next_valid_ticket(self):
        self.enroll()
        self.now += RESERVATION
        self.change("enqueue", "G")
        self.now += WAIT_LIMIT - RESERVATION
        self.assertIsNone(self.poll())
        self.assertEqual(self.change("status", "A")["state"], "absent")
        self.assertEqual(self.change("status", "B")["state"], "absent")
        self.now += 61
        self.assertEqual([row["issue"] for row in self.poll()["reserved"]], ["G"])

    def test_concurrent_claim_preserves_running_ticket(self):
        self.enroll()
        self.now += RESERVATION

        def probe(mode):
            self.change("claim", "A", run_id="concurrent-run")
            return True

        self.assertIsNone(self.poll(probe))
        self.assertEqual(self.change("status", "A")["state"], "running")

    def test_same_version_web_reports_six_reservations(self):
        self.args.resource = "lab"
        self.enroll()
        self.now += 61
        self.assertEqual([row["issue"] for row in self.poll()["reserved"]], list("ABCDEF"))

    def test_http_requires_a_signature_over_the_exact_body(self):
        self.enroll()
        self.now += 61
        envelope = report(self.args, lambda mode: True, now=self.now)
        opener = MagicMock()
        opener.open.return_value.__enter__.return_value.read.return_value = '{"status":"accepted"}'
        url = "http://team.example/team/hooks/autopilots/test"
        with self.assertRaisesRegex(ValueError, "签名密钥"):
            deliver(url, envelope, opener=opener)
        opener.open.assert_not_called()
        deliver(url, envelope, signing_secret="test-secret", opener=opener)
        request = opener.open.call_args.args[0]
        expected = hmac.new(b"test-secret", request.data, hashlib.sha256).hexdigest()
        self.assertEqual(request.get_header("X-hub-signature-256"), "sha256=" + expected)

    def test_webhook_dedupes_repeated_observations(self):
        self.enroll()
        self.now += 61
        opener = MagicMock()
        opener.open.return_value.__enter__.return_value.read.return_value = '{"status":"accepted"}'
        url = "https://team.example/team/hooks/autopilots/test"
        for second in (self.now, self.now + 1):
            deliver(url, report(self.args, lambda mode: True, now=second), opener=opener)
        requests = [call.args[0] for call in opener.open.call_args_list]
        self.assertEqual(requests[0].get_header("Idempotency-key"), requests[1].get_header("Idempotency-key"))
        self.assertIsNone(requests[0].get_header("Authorization"))


if __name__ == "__main__":
    unittest.main()
