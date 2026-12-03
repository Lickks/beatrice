from argparse import Namespace
import hashlib
import hmac
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import MagicMock, patch

from team_resource_queue import RESERVATION, WAIT_LIMIT, execute
from team_resource_watch import deliver, event_key, notify, report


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

    def test_busy_holder_defers_in_place_and_only_new_ticket_is_signalled(self):
        self.enroll()
        self.now += 61
        self.assertEqual([r["ticket"] for r in self.poll()["reserved"]], ["A"])
        self.change("claim", "A", run_id="owner")
        with self.assertRaises(ValueError):
            self.change("defer", "A", run_id="other", next_ticket="A2")
        for _ in range(2):
            self.assertEqual(self.change("defer", "A", run_id="owner", next_ticket="A2")["ticket"], "A2")
        self.now += 61
        self.assertIsNone(self.poll(lambda mode: False))
        self.assertEqual(self.change("status", "B")["ready"], [])
        self.assertEqual([r["ticket"] for r in self.poll()["reserved"]], ["A2"])
        self.assertEqual(self.change("status", "B")["state"], "waiting")

    def test_batch_waits_for_lock_and_matching_deployment_before_waking_one_of_six(self):
        self.args.resource = "lab"
        probe = self.args.db.parent / "lab-batch-probe"
        probe.write_text("#!/bin/sh\nexit 1\n")
        probe.chmod(0o700)
        for task in "ABCDEF":
            args = Namespace(action="enqueue", issue=task, ticket=task, resource="lab", db=self.args.db,
                             mode="exclusive", version="abc", batch=True)
            self.assertEqual(execute(args, now=self.now)["state"], "waiting")
        self.now += 61
        self.assertIsNone(self.poll(lambda mode: False))
        mismatch = self.poll()
        self.assertEqual([(r["issue"], r["batch_state"]) for r in mismatch["reserved"]], [("A", "needs_restore")])
        self.assertEqual(self.change("status", "B")["ready"], [])
        with self.assertRaises(ValueError):
            self.change("claim", "A", run_id="owner")
        probe.write_text("#!/bin/sh\nexit 0\n")
        ready = self.poll()
        self.assertEqual([(r["issue"], r["batch_state"]) for r in ready["reserved"]], [("A", "ready")])
        self.assertNotEqual(event_key(mismatch), event_key(ready))
        with self.assertRaisesRegex(ValueError, "持锁领取批测票"):
            self.change("claim", "A", run_id="owner")
        self.assertEqual(self.change("finish", "A")["ready"], [])
        self.now += 61
        self.assertEqual([r["issue"] for r in self.poll()["reserved"]], ["B"])

    def test_one_restore_request_for_six_shared_tickets(self):
        self.args.resource = "lab"
        self.enroll()
        for task in "ABCDEF":
            self.change("enqueue", task, batch=True)
        self.now += 61
        for state, expected in (("needs_restore", ["A"]), ("ready", list("ABCDEF"))):
            probe = MagicMock(return_value=state)
            data = report(self.args, lambda mode: True, now=self.now, batch_probe=probe)["eventPayload"]
            self.assertEqual([row["issue"] for row in data["reserved"]], expected)
            probe.assert_called_once_with(self.args.db, "same", "shared")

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
        envelope = report(self.args, lambda mode: True, now=self.now)
        deliver(url, envelope, opener=opener)
        renewed = report(self.args, lambda mode: True, now=self.now + RESERVATION)
        deliver(url, renewed, opener=opener)
        requests = [call.args[0] for call in opener.open.call_args_list]
        self.assertEqual(requests[0].get_header("Idempotency-key"), requests[1].get_header("Idempotency-key"))
        self.assertIsNone(requests[0].get_header("Authorization"))

    @patch("team_resource_watch.deliver")
    def test_receipt_stops_recurring_recovery_and_allows_one_explicit_retry(self, deliver_mock):
        self.enroll()
        self.change("claim", "A", run_id="run-a")
        self.now += 61
        url = "https://team.example/team/hooks/autopilots/test"
        deliver_mock.side_effect = [OSError(), {"status": "duplicate", "delivery_id": "delivery-b"},
                                    {"status": "accepted", "delivery_id": "retry-b"},
                                    {"status": "accepted", "delivery_id": "delivery-c"}]

        def check(retry=None):
            envelope = report(self.args, lambda mode: True, now=self.now)
            return notify(self.args.db, url, envelope, None, retry)

        with self.assertRaises(OSError):
            check()
        self.now += 181
        self.assertEqual(check()[0]["delivery_id"], "delivery-b")
        self.now += 181
        self.assertEqual(check(), [])
        self.assertEqual(check("wrong-delivery"), [])
        self.assertEqual(check("delivery-b")[0]["delivery_id"], "retry-b")
        self.assertEqual(check("delivery-b"), [])
        self.change("finish", "B")
        self.assertEqual(check("delivery-b"), [])
        self.assertEqual(check()[0]["delivery_id"], "delivery-c")
        self.assertEqual(deliver_mock.call_count, 4)
        requested = [call.args[1]["eventPayload"]["recovery"]["next"]["issue"]
                     for call in deliver_mock.call_args_list]
        self.assertEqual(requested, ["B", "B", "B", "C"])

    @patch("team_resource_watch.deliver")
    def test_remaining_shared_reservations_keep_their_receipts(self, deliver_mock):
        self.args.resource = "lab"
        self.enroll()
        self.now += 61
        url = "https://team.example/team/hooks/autopilots/test"
        deliver_mock.return_value = {"status": "ignored", "delivery_id": "paused"}
        check = lambda: notify(self.args.db, url, report(self.args, lambda mode: True, now=self.now), None)
        self.assertEqual(len(check()), 6)
        self.change("claim", "A", run_id="run-a")
        self.assertEqual(check(), [])
        self.assertEqual(deliver_mock.call_count, 6)


if __name__ == "__main__":
    unittest.main()
