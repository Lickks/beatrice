from argparse import Namespace
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import unittest

from team_resource_queue import execute, RESERVATION


class ResourceQueueTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = Path(self.temp.name) / "queue.sqlite3"

    def change(self, action, task, *, resource="desktop", mode="exclusive", version="", now=100, ticket=None):
        return execute(Namespace(action=action, issue=task, ticket=ticket or task, resource=resource,
                                 mode=mode, version=version, db=self.db), now=now)

    def test_one_desktop_grant_at_a_time_and_fifo(self):
        self.assertEqual(self.change("enqueue", "A")["state"], "reserved")
        self.change("claim", "A")
        for task in "BCD":
            self.assertEqual(self.change("enqueue", task)["state"], "waiting")
        self.assertEqual([x["issue"] for x in self.change("finish", "A")["ready"]], ["B"])
        self.change("claim", "B")
        with self.assertRaises(ValueError):
            self.change("claim", "B")
        self.assertEqual([x["issue"] for x in self.change("finish", "B")["ready"]], ["C"])

    def test_expired_reservation_and_duplicate_enrollment(self):
        self.change("enqueue", "A")
        self.assertEqual(self.change("enqueue", "A", ticket="second")["ticket"], "A")
        self.change("enqueue", "B")
        self.assertEqual(self.change("status", "B", now=100 + RESERVATION)["state"], "reserved")
        self.assertEqual(self.change("status", "A", now=100 + RESERVATION)["state"], "absent")

    def test_web_shares_version_but_exclusive_waiter_is_not_bypassed(self):
        def web(action, task):
            return self.change(action, task, resource="lab", mode="shared", version="a")
        self.assertEqual(web("enqueue", "A")["state"], "reserved")
        self.assertEqual(web("enqueue", "B")["state"], "reserved")
        web("claim", "A")
        web("claim", "B")
        self.assertEqual(self.change("enqueue", "C", resource="lab")["state"], "waiting")
        self.assertEqual(web("enqueue", "D")["state"], "waiting")
        self.assertEqual(web("finish", "A")["ready"], [])
        self.assertEqual([x["issue"] for x in web("finish", "B")["ready"]], ["C"])

    def test_web_different_version_waits(self):
        self.change("enqueue", "A", resource="lab", mode="shared", version="a")
        result = self.change("enqueue", "B", resource="lab", mode="shared", version="b")
        self.assertEqual(result["state"], "waiting")
        self.assertEqual([x["issue"] for x in self.change("finish", "A", resource="lab")["ready"]], ["B"])

    def test_web_reserves_six_slots_and_seventh_waits(self):
        def web(action, task):
            return self.change(action, task, resource="lab", mode="shared", version="a")

        for task in "ABCDEF":
            self.assertEqual(web("enqueue", task)["state"], "reserved")
            web("claim", task)
        self.assertEqual(web("enqueue", "G")["state"], "waiting")
        self.assertEqual([x["issue"] for x in web("finish", "A")["ready"]], ["G"])

    def test_lock_busy_keeps_head_reserved_for_retry(self):
        self.change("enqueue", "A")
        self.change("claim", "A")
        self.change("enqueue", "B")
        self.assertEqual(self.change("defer", "A")["state"], "reserved")
        self.assertEqual(self.change("status", "B")["state"], "waiting")

    def test_simultaneous_requests_reserve_exactly_one(self):
        with ThreadPoolExecutor(max_workers=5) as jobs:
            states = list(jobs.map(lambda task: self.change("enqueue", task)["state"], "ABCDE"))
        self.assertEqual(states.count("reserved"), 1)

    def test_other_task_cannot_claim_a_ticket(self):
        self.change("enqueue", "A")
        with self.assertRaises(ValueError):
            self.change("claim", "B", ticket="A")


if __name__ == "__main__":
    unittest.main()
