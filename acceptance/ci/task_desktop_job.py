#!/usr/bin/env python3
"""Submit or inspect a detached desktop validation on the 227 task lab."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


ROOT = Path.home() / "beatrice-desktop-linux" / "task-jobs"
RUNNER = Path(__file__).resolve().with_name("task_lab.py")
LEASE = Path.home() / "beatrice-lab" / "tools" / "team_resource_lease.py"


def write_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False) + "\n", encoding="utf-8")
    temporary.replace(path)


def run(job, lock_fd):
    request = json.loads((job / "request.json").read_text())
    env = os.environ.copy()
    env.pop("ACC_CASE", None)
    if request["case"]:
        env["ACC_CASE"] = "(" + "|".join(request["case"]) + ")"
    env["ACC_WEEKLY"] = "1" if request["weekly"] else "0"
    env.setdefault("ELECTRON_MIRROR", "https://npmmirror.com/mirrors/electron/")
    env["PYTHONUNBUFFERED"] = "1"
    command = [sys.executable, str(RUNNER), request["task"], request["sha"], "--desktop", *request["files"]]
    if request.get("peer_window"):
        command.append("--peer-window")
    if request.get("ticket"):
        lease = [sys.executable, str(LEASE), "--issue", request["task"], "--ticket", request["ticket"],
                 "--run-id", request["run_id"], "--task-desktop-version", request["sha"]]
        if request.get("previous_ticket"):
            lease.extend(("--previous-ticket", request["previous_ticket"], "--previous-run", request["previous_run"]))
        command = [*lease, "--", *command]
    code = 1
    try:
        deadline = time.monotonic() + 900
        while True:
            code = subprocess.run(
                command, env=env, stdin=subprocess.DEVNULL, pass_fds=(lock_fd,), check=False,
            ).returncode
            if code != 75 or request.get("ticket") or time.monotonic() >= deadline:
                break
            print("独立 lab 暂无名额，30 秒后复查。", flush=True)
            time.sleep(30)
    finally:
        write_json(job / "result.json", {"exit_code": code})
        os.close(lock_fd)


def read_status(job, running):
    result = job / "result.json"
    answer = {"id": job.name, "log": str(job / "run.log")}
    if result.exists():
        answer.update(status="finished", **json.loads(result.read_text()))
    else:
        answer["status"] = "running" if running else "interrupted"
    if (job / "run.log").exists():
        with (job / "run.log").open(errors="replace") as log:
            for line in log:
                if line.startswith("证据目录 "):
                    answer["report_directory"] = line.removeprefix("证据目录 ").strip()
    return answer


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    start = commands.add_parser("start")
    start.add_argument("task")
    start.add_argument("sha")
    start.add_argument("files", nargs="+")
    start.add_argument("--case", action="append", default=[])
    start.add_argument("--weekly", action="store_true")
    start.add_argument("--attempt", type=int, default=1)
    start.add_argument("--peer-window", action="store_true")
    start.add_argument("--ticket")
    start.add_argument("--run-id")
    start.add_argument("--previous-ticket")
    start.add_argument("--previous-run")
    status = commands.add_parser("status")
    status.add_argument("id")
    worker = commands.add_parser("_run", help=argparse.SUPPRESS)
    worker.add_argument("id")
    worker.add_argument("lock_fd", type=int)
    args = parser.parse_args()

    if args.command == "start":
        if (not re.fullmatch(r"[A-Za-z0-9._-]{1,100}", args.task)
                or not re.fullmatch(r"[a-f0-9]{40}", args.sha)
                or not all(re.fullmatch(r"acceptance/desktop/[\w.-]+\.test\.mjs", f) for f in args.files)
                or not all(re.fullmatch(r"D-\d+", case) for case in args.case)
                or args.attempt < 1
                or bool(args.ticket) != bool(args.run_id)
                or bool(args.previous_ticket) != bool(args.previous_run)
                or args.previous_ticket and not args.ticket
                or any(ticket and not re.fullmatch(r"[a-f0-9]{32}", ticket)
                       for ticket in (args.ticket, args.previous_ticket))):
            parser.error("请提供任务号、完整提交、桌面用例路径和有效的用例编号")
        request = {key: value for key, value in vars(args).items() if key != "command"}
        for key in ("peer_window", "ticket", "run_id", "previous_ticket", "previous_run"):
            if not request[key]:
                del request[key]
        # The same ticket and attempt only create one job, even when Team reconnects.
        identity = {key: value for key, value in request.items() if key not in ("run_id", "previous_run", "previous_ticket")}
        args.id = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()[:32]
        job = ROOT / args.id
        ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
        job.mkdir(mode=0o700, exist_ok=True)
    else:
        if not re.fullmatch(r"[a-f0-9]{32}", args.id):
            parser.error("运行 ID 必须是 32 位十六进制")
        job = ROOT / args.id
        if not (job / "request.json").is_file():
            parser.error("找不到运行")
    if args.command == "_run":
        run(job, args.lock_fd)
        return

    with (job / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(json.dumps(read_status(job, running=True)))
            return
        running = False
        if args.command == "start" and not (job / "request.json").exists():
            write_json(job / "request.json", request)
            with (job / "run.log").open("ab") as output:
                subprocess.Popen(
                    [sys.executable, str(Path(__file__).resolve()), "_run", args.id, str(lock.fileno())],
                    stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                    start_new_session=True, pass_fds=(lock.fileno(),),
                )
            running = True
        print(json.dumps(read_status(job, running=running)))


if __name__ == "__main__":
    main()
