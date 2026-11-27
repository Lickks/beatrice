#!/usr/bin/env python3
"""Host-local admission queue. Existing dev/lab locks protect actual execution."""

import argparse
import json
from pathlib import Path
import sqlite3
import time
from uuid import UUID


RESERVATION = 300
WAIT_LIMIT = 12 * 3600
RUN_LIMIT = 6 * 3600
WEB_LIMIT = 6


def advance(db, resource, now):
    rows = db.execute("SELECT * FROM tickets WHERE resource = ? ORDER BY position", (resource,)).fetchall()
    occupied = [row for row in rows if row["state"] != "waiting"]
    for row in rows:
        if row["state"] != "waiting":
            continue
        if occupied and (
            len(occupied) >= WEB_LIMIT or row["mode"] != "shared"
            or any(item["mode"] != "shared" or item["version"] != row["version"] for item in occupied)
        ):
            break
        db.execute("UPDATE tickets SET state = 'reserved', deadline = ? WHERE ticket = ?",
                   (now + RESERVATION, row["ticket"]))
        occupied.append(row)
        if row["mode"] == "exclusive":
            break


def transition(db, args, now):
    ticket = args.ticket
    row = db.execute("SELECT * FROM tickets WHERE ticket = ?", (ticket,)).fetchone()
    if row and (row["resource"], row["issue"]) != (args.resource, args.issue):
        raise ValueError("排队票据属于另一组资源或任务")
    advance(db, args.resource, now)
    if args.action == "enqueue":
        waiting = db.execute(
            "SELECT * FROM tickets WHERE resource = ? AND issue = ? AND mode = ?",
            (args.resource, args.issue, args.mode),
        ).fetchone()
        if waiting is not None:
            if waiting["version"] != args.version:
                raise ValueError("任务已有另一版本的票据，结束原票据后再排队")
            ticket = waiting["ticket"]
        elif row is None:
            db.execute(
                "INSERT INTO tickets(ticket, resource, issue, mode, version, state, deadline)"
                " VALUES (?, ?, ?, ?, ?, 'waiting', ?)",
                (ticket, args.resource, args.issue, args.mode, args.version, now + WAIT_LIMIT),
            )
        else:
            raise ValueError("重试排队必须沿用原模式")
    elif args.action in ("claim", "defer"):
        old, new, limit = (("reserved", "running", RUN_LIMIT) if args.action == "claim"
                           else ("running", "reserved", RESERVATION))
        if db.execute("UPDATE tickets SET state = ?, deadline = ? WHERE ticket = ? AND state = ?",
                      (new, now + limit, ticket, old)).rowcount != 1:
            raise ValueError("票据尚未轮到、已经使用或已过期")
    elif args.action == "finish":
        db.execute("DELETE FROM tickets WHERE ticket = ?", (ticket,))
    advance(db, args.resource, now)
    row = db.execute("SELECT state FROM tickets WHERE ticket = ?", (ticket,)).fetchone()
    ready = db.execute(
        "SELECT ticket, issue, mode, version, deadline FROM tickets WHERE resource = ? AND state = 'reserved' "
        "AND ticket != ? ORDER BY position",
        (args.resource, ticket),
    )
    return {"ticket": ticket, "state": row["state"] if row else "absent", "ready": [dict(item) for item in ready]}


def execute(args, *, now=None):
    now = int(time.time()) if now is None else now
    pending = args.db.parent
    pending.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(args.db, timeout=15)
    try:
        db.row_factory = sqlite3.Row
        with db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("""
                CREATE TABLE IF NOT EXISTS tickets (
                    position INTEGER PRIMARY KEY,
                    ticket TEXT UNIQUE NOT NULL,
                    resource TEXT NOT NULL,
                    issue TEXT NOT NULL,
                    mode TEXT NOT NULL,
                    version TEXT NOT NULL,
                    state TEXT NOT NULL,
                    deadline INTEGER NOT NULL,
                    UNIQUE(resource, issue, mode)
                )
            """)
            db.execute("DELETE FROM tickets WHERE resource = ? AND deadline <= ?", (args.resource, now))
            return transition(db, args, now)
    finally:
        db.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("enqueue", "claim", "defer", "finish", "status"))
    parser.add_argument("--db", type=Path)
    parser.add_argument("--resource", choices=("desktop", "lab"), required=True)
    parser.add_argument("--ticket", type=lambda value: UUID(value).hex, required=True)
    parser.add_argument("--issue", required=True)
    parser.add_argument("--mode", choices=("exclusive", "shared"), default="exclusive")
    parser.add_argument("--version", default="")
    args = parser.parse_args()
    if args.mode == "shared" and (args.resource != "lab" or not args.version):
        parser.error("共享排队仅用于明确了测试版本的 lab")
    if args.db is None:
        root = Path("C:/Temp") if args.resource == "desktop" else Path.home() / ".beatrice-locks"
        args.db = root / "team-resource-queue.sqlite3"
    try:
        print(json.dumps(execute(args), ensure_ascii=False))
    except (ValueError, OSError, sqlite3.Error) as error:
        parser.exit(1, f"资源排队失败：{error}\n")


if __name__ == "__main__":
    main()
