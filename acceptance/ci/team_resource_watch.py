#!/usr/bin/env python3
"""Report queue recovery candidates to the project's existing Team webhook."""

import argparse
from contextlib import closing
import hashlib
import hmac
import json
import os
import sqlite3
from pathlib import Path
import subprocess
import sys
import time
import urllib.parse
import urllib.request

from team_resource_queue import RESERVATION, RUN_LIMIT, batch_readiness, execute

EVENT = "resource_queue.reconcile"
HANDOFF_GRACE = 60


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def candidate(row):
    return {key: row[key] for key in ("issue", "ticket", "mode", "version", "deadline")}


def report(args, lock_free, *, now, batch_probe=None, reserve_batch=None):
    scan = argparse.Namespace(action="scan", resource=args.resource, db=args.db)
    rows = execute(scan, now=now)
    renewed = set()
    changed = False
    for row in rows:
        if (row["state"] != "reserved" or row["run_id"] is not None
                or row["deadline"] > now or (not row["task_desktop"] and not lock_free(row["mode"]))):
            continue
        action = "renew" if (row["wait_deadline"] or 0) > now else "discard"
        if execute(argparse.Namespace(action=action, resource=args.resource, db=args.db,
                                      issue=row["issue"], ticket=row["ticket"], run_id=None,
                                      expected_state="reserved", expected_deadline=row["deadline"]), now=now):
            changed = True
            if action == "renew":
                renewed.add(row["ticket"])
    if changed:
        rows = execute(scan, now=now)
    reservations = [candidate(row) for row in rows
                    if row["state"] == "reserved" and row["deadline"] > now
                    and (row["ticket"] in renewed or row["deadline"] <= now + RESERVATION - HANDOFF_GRACE)
                    and (row["task_desktop"] or row["batch"] and reserve_batch is not None or lock_free(row["mode"]))]
    active = [row for row in rows if row["state"] != "waiting"]
    waiting = next((row for row in rows if row["state"] == "waiting" and row["deadline"] > now), None)
    recovery = None
    if (not reservations and len(active) == 1 and active[0]["state"] == "running"
            and active[0]["run_id"] and waiting
            and active[0]["deadline"] <= now + RUN_LIMIT - HANDOFF_GRACE
            and (waiting["task_desktop"] or waiting["batch"] and reserve_batch is not None or lock_free("exclusive"))):
        owner = active[0]
        recovery = {"previous": {**candidate(owner), "run_id": owner["run_id"]}, "next": candidate(waiting)}
    if not reservations and recovery is None:
        return None
    candidates = [recovery["next"]] if recovery else reservations
    independent = {row["ticket"] for row in rows if row["task_desktop"]}
    batch_tickets = {row["ticket"] for row in rows if row.get("batch")}
    observations = {}
    for item in candidates.copy():
        lease_request = {**item, "task_desktop": item["ticket"] in independent}
        if item["ticket"] in independent:
            if not reserve_batch or reserve_batch(args.db, lease_request,
                                                 recovering=recovery is not None) != "ready":
                if recovery:
                    return None
                reservations.remove(item)
        elif item["ticket"] in batch_tickets:
            probe = batch_probe or batch_readiness
            key = (item["version"], item["mode"])
            if key in observations and observations[key] != "ready":
                reservations.remove(item)
                continue
            if reserve_batch:
                observations[key] = reserve_batch(args.db, lease_request,
                                                  recovering=recovery is not None)
            elif key not in observations:
                observations[key] = probe(args.db, *key)
            state = observations[key]
            if state == "busy":
                if recovery:
                    return None
                reservations.remove(item)
            else:
                item["batch_state"] = state
        if recovery and "lease_generation" in lease_request:
            # Delivery may succeed while Team defers because the previous run is still closing.
            # Allow a new recovery notification only when the host grants a new physical lease.
            item["lease_generation"] = str(lease_request["lease_generation"])
    if not reservations and recovery is None:
        return None
    return {"event": EVENT, "eventPayload": {"project": args.project, "resource": args.resource,
            "observed_at": now, "reserved": reservations, "recovery": recovery}}


def event_key(payload):
    if payload.get("job_result"):
        identity = [payload["project"], payload["resource"], "job_result", payload["job_result"]["id"]]
        return hashlib.sha256(json.dumps(identity).encode()).hexdigest()
    recovery = payload["recovery"]
    handoff = (["recovery", recovery["previous"]["ticket"], recovery["previous"]["run_id"],
                recovery["next"]["ticket"]] if recovery else
               ["reserved", *sorted(row["ticket"] for row in payload["reserved"])])
    identity = [payload["project"], payload["resource"], *handoff]
    items = [recovery["next"]] if recovery else payload["reserved"]
    for item in items:
        if recovery and item.get("lease_generation"):
            identity.append(item["lease_generation"])
        if item.get("batch_state"):
            identity.extend([item["version"], item["batch_state"]])
    return hashlib.sha256(json.dumps(identity).encode()).hexdigest()


def deliver(webhook, envelope, *, signing_secret=None, opener=None, retry=False):
    url = urllib.parse.urlsplit(webhook)
    if (url.scheme not in {"http", "https"} or not url.hostname or url.username or url.query or url.fragment
            or not url.path.startswith("/team/hooks/autopilots/")):
        raise ValueError("配置文件必须包含 Team 自动化的 HTTP(S) Webhook")
    if url.scheme == "http" and not signing_secret:
        raise ValueError("HTTP Webhook 必须配置签名密钥")
    dedupe = event_key(envelope["eventPayload"]) + ("-retry" if retry else "")
    body = json.dumps(envelope).encode("utf-8")
    headers = {"Content-Type": "application/json", "Idempotency-Key": "resource-queue-" + dedupe}
    if signing_secret:
        digest = hmac.new(signing_secret.encode("utf-8"), body, hashlib.sha256).hexdigest()
        headers["X-Hub-Signature-256"] = "sha256=" + digest
    request = urllib.request.Request(webhook, method="POST", data=body, headers=headers)
    opener = opener or urllib.request.build_opener(NoRedirect())
    with opener.open(request, timeout=10) as response:
        receipt = json.load(response)
    if receipt["status"] not in {"accepted", "duplicate", "ignored", "skipped", "failed"}:
        raise ValueError("Team 没有接受巡检信号")
    return receipt


def notify(db_path, webhook, envelope, signing_secret, retry_delivery=None):
    payload = envelope["eventPayload"]
    # A reservation can disappear from a shared batch while its peers still wait.
    # Give each reservation a stable identity across changes to that batch.
    candidates = [dict(payload, reserved=[row]) for row in payload["reserved"]] or [payload]
    outbox = db_path.with_name(db_path.name + ".notifications")
    delivered = []
    with closing(sqlite3.connect(outbox, timeout=2)) as db:
        with db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("""CREATE TABLE IF NOT EXISTS receipts (
                event_key TEXT NOT NULL, retry INTEGER NOT NULL, delivery_id TEXT NOT NULL,
                PRIMARY KEY (event_key, retry)
            )""")
        for item in candidates:
            key = event_key(item)
            retry = retry_delivery is not None
            with db:
                db.execute("BEGIN IMMEDIATE")
                original = db.execute("SELECT delivery_id FROM receipts WHERE event_key = ? AND retry = 0",
                                      (key,)).fetchone()
                if retry and original != (retry_delivery,):
                    continue
                if (not retry and original) or db.execute(
                    "SELECT 1 FROM receipts WHERE event_key = ? AND retry = 1", (key,)
                ).fetchone():
                    continue
                receipt = deliver(webhook, {**envelope, "eventPayload": item},
                                  signing_secret=signing_secret, retry=retry)
                delivery_id = receipt["delivery_id"]
                if not isinstance(delivery_id, str) or not delivery_id:
                    raise ValueError("Team 未返回投递编号")
                db.execute("INSERT INTO receipts VALUES (?, ?, ?)", (key, int(retry), delivery_id))
                delivered.append(receipt)
    return delivered


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, required=True)
    parser.add_argument("--resource", choices=("desktop", "lab"), required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--webhook-file", type=Path, required=True)
    parser.add_argument("--signing-secret-file", type=Path, help="HTTP Webhook 必填的签名密钥文件")
    parser.add_argument("--log-file", type=Path, help="无窗口运行时使用的错误日志")
    parser.add_argument("--retry-delivery", help="额度恢复后，用原投递编号重试仍有效的交接一次")
    parser.add_argument("--shared-lock-probe", type=json.loads)
    parser.add_argument("--lock-probe", nargs=argparse.REMAINDER, required=True)
    args = parser.parse_args()
    if not args.lock_probe or (args.resource == "lab" and not args.shared_lock_probe):
        parser.error("必须配置实际锁探测命令，lab 还需配置共享锁探测命令")

    creation_flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

    def lock_free(mode):
        command = args.shared_lock_probe if mode == "shared" else args.lock_probe
        return subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=15, check=False,
                              creationflags=creation_flags).returncode == 0

    def log_message(message):
        if args.log_file:
            with args.log_file.open("a", encoding="utf-8") as log:
                log.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}\n")
        else:
            print(message, file=sys.stderr)

    try:
        webhook = args.webhook_file.read_text(encoding="utf-8").strip()
        signing_secret = (args.signing_secret_file.read_text(encoding="utf-8").strip()
                          if args.signing_secret_file else None)
        reserve_batch = None
        if args.resource == "lab" and os.name == "posix":
            from team_resource_lease import reserve as reserve_batch
            from task_desktop_job import completed_jobs, dispatch_reserved, reconcile_jobs
            reconcile_jobs(args.db)
        envelope = report(args, lock_free, now=int(time.time()), reserve_batch=reserve_batch)
        if envelope and args.resource == "lab" and os.name == "posix":
            if not dispatch_reserved(envelope):
                envelope = None
        receipts = notify(args.db, webhook, envelope, signing_secret, args.retry_delivery) if envelope else []
        if args.resource == "lab" and os.name == "posix":
            for result in completed_jobs():
                completion = {"event": EVENT, "eventPayload": {"project": args.project, "resource": "lab",
                              "observed_at": int(time.time()), "reserved": [], "recovery": None,
                              "job_result": result}}
                receipts.extend(notify(args.db, webhook, completion, signing_secret, args.retry_delivery))
        for receipt in receipts:
            log_message(f"资源交接投递 {receipt['delivery_id']} 状态 {receipt['status']}")
        if args.retry_delivery and not receipts:
            log_message("原投递对应的交接已变化、资源仍忙或已补发。")
            return 1
    except (OSError, ValueError, KeyError, sqlite3.Error, subprocess.SubprocessError) as error:
        # HTTP exceptions can contain the URL, which is the webhook credential.
        message = f"资源巡检未完成（{type(error).__name__}），请检查锁探测、Webhook 配置及投递记录。"
        log_message(message)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
