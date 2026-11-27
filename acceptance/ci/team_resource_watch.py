#!/usr/bin/env python3
"""Reconcile a project resource queue independently of any employee run."""

import argparse
from getpass import getpass
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

from team_resource_queue import execute


TERMINAL = {"completed", "failed", "cancelled"}
CLOSED = {"done", "closed"}
PENDING = {"queued", "dispatched", "running", "deferred", "waiting_local_directory"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Team:
    def __init__(self, url, token_file):
        origin = urllib.parse.urlsplit(url)
        if origin.scheme != "https" or not origin.hostname or origin.username or origin.path not in ("", "/"):
            raise ValueError("Team 地址必须是 HTTPS origin")
        if origin.query or origin.fragment:
            raise ValueError("Team 地址不能带 query 或 fragment")
        self.origin = url.rstrip("/")
        self.token_file = token_file
        self.opener = urllib.request.build_opener(NoRedirect())

    def _request(self, method, path, body=None, *, token=None, key=None):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        if key:
            headers["Idempotency-Key"] = key
        request = urllib.request.Request(self.origin + path, headers=headers, method=method,
                                         data=None if body is None else json.dumps(body).encode())
        with self.opener.open(request, timeout=10) as response:
            return json.load(response)["result"]

    def read_token(self):
        token = self.token_file.read_text(encoding="utf-8").strip()
        if not token:
            raise ValueError("Team 节点票为空")
        return token

    def request(self, method, path, body=None, *, key=None):
        return self._request(method, "/team/v1" + path, body, token=self.read_token(), key=key)

    def store_token(self, token):
        directory = self.token_file.parent
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if os.name != "nt" and directory.stat().st_mode & 0o077:
            raise ValueError("节点票目录必须只对巡检账号开放")
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as file:
            pending = Path(file.name)
            try:
                file.write(token + "\n")
                file.close()
                pending.replace(self.token_file)
            finally:
                pending.unlink(missing_ok=True)

    def authorize(self, username, project, space):
        if not sys.stdin.isatty():
            raise ValueError("首次授权需要在巡检账号的交互终端登录")
        session = self._request("POST", "/auth/login", {"username": username, "password": getpass("Beatrice 密码：")})
        token = session["node_token"]
        detail = self._request("GET", "/team/v1/projects/" + urllib.parse.quote(project, safe=""), token=token)
        if detail["space_id"] != space:
            raise ValueError("项目不属于配置的团队空间")
        self.store_token(token)

    def refresh(self):
        token = self.read_token()
        session = self._request("POST", "/auth/node-token", token=token)
        self.store_token(session["node_token"])


def queue(args, action, now, row=None):
    fields = dict(action=action, resource=args.resource, db=args.db)
    if row is not None:
        fields.update(ticket=row["ticket"], issue=row["issue"], run_id=row["run_id"],
                      expected_deadline=row["deadline"], expected_state=row["state"])
    return execute(argparse.Namespace(**fields), now=now)


def notice(team, path, issue, row, message, employee_id=None):
    if issue.get("assignee_type") == "squad":
        squad = team.request("GET", "/squads/" + urllib.parse.quote(issue["assignee_id"], safe=""))
        assignee = squad["leader_id"]
    else:
        assignee = issue.get("assignee_id")
    team.request("POST", path + "/comments", {
        "content": message,
        "suppress_employee_ids": sorted({uid for uid in (assignee, employee_id) if uid}),
    }, key="resource-queue-" + row["ticket"])


def recover_running(args, team, path, issue, row, runs, lock_free, now, closed):
    owner = next((run for run in runs if run["id"] == row["run_id"]), None)
    if row["run_id"] and owner is None:
        return
    if owner and owner["status"] not in TERMINAL:
        return
    if any(run["status"] in PENDING and (owner is None or run["employee_id"] == owner["employee_id"])
           for run in runs):
        return
    if not runs or not lock_free("exclusive"):
        return
    if not closed:
        notice(team, path, issue, row, "资源已释放，但取证或测试运行未结束排队票据。"
               "队列会继续推进。如本轮证据缺失，请先检查执行日志，再继续当前阶段。",
               owner["employee_id"] if owner else None)
    queue(args, "discard", now, row)


def reconcile(args, team, lock_free, *, now):
    errors = []
    # A sweep may free a slot. Read the queue again before delivering its next grants.
    for phase in ("cleanup", "delivery"):
        for row in queue(args, "scan", now):
            if phase == "cleanup" and row["state"] == "reserved":
                continue
            if phase == "delivery" and row["state"] != "reserved":
                continue
            if row["state"] == "waiting" and row["deadline"] > now:
                continue
            try:
                reconcile_ticket(args, team, lock_free, row, now)
            except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
                # HTTPError's string contains status and reason but may include server text.
                reason = f"HTTP {error.code}" if isinstance(error, urllib.error.HTTPError) else type(error).__name__
                errors.append(f"{row['issue']}：{reason}")
    return errors


def reconcile_ticket(args, team, lock_free, row, now):
    space = urllib.parse.quote(args.space, safe="")
    query = urllib.parse.urlencode({"q": row["issue"], "project": args.project, "archived": "include"})
    if row["issue"].startswith("tiss_"):
        path = "/issues/" + urllib.parse.quote(row["issue"], safe="")
        issue = team.request("GET", path)
    else:
        matches = team.request("GET", f"/spaces/{space}/issues?{query}")["issues"]
        issue = next((match for match in matches if match["identifier"] == row["issue"]), None)
        if issue is None:
            raise ValueError("队列中的任务无法核对")
        path = "/issues/" + urllib.parse.quote(issue["id"], safe="")
    if (issue["project_id"], issue["space_id"]) != (args.project, args.space):
        raise ValueError("任务不属于队列配置的项目")
    closed = issue["status_category"] in CLOSED or issue["archived_at"]
    if row["state"] == "running":
        recover_running(args, team, path, issue, row, team.request("GET", path + "/runs"), lock_free, now, closed)
        return
    if closed:
        queue(args, "discard", now, row)
        return
    if row["state"] == "waiting":
        notice(team, path, issue, row, "资源排队已到截止时间。请确认设备和工作阶段后重新排队。")
        queue(args, "discard", now, row)
        return

    prop = args.shared_property if row["mode"] == "shared" else args.exclusive_property
    rule = next((rule for rule in team.request("GET", path + "/wakeups")
                 if rule["mode"] == "once"
                 and (rule.get("condition") or {}).get("property_id") == prop
                 and (rule.get("condition") or {}).get("value") == row["ticket"]), None)
    if rule is not None and rule.get("last_run_id"):
        runs = team.request("GET", path + "/runs")
        target = rule["last_run_id"]
        related = []
        for run in reversed(runs):
            if run["id"] == target or run.get("retry_of_run_id") in related or run.get("rerun_of_run_id") in related:
                related.append(run["id"])
        if any(run["id"] in related and run["status"] in PENDING for run in runs):
            queue(args, "renew", now, row)
            return
    elif rule is not None and rule["enabled"] and issue["properties"].get(prop) != row["ticket"]:
        if row["wait_deadline"] > now:
            if lock_free(row["mode"]) and queue(args, "renew", now, row):
                team.request("PATCH", path, {"properties": {prop: row["ticket"]},
                                             "expected_revision": issue["revision"], "suppress_run": True})
            return
    if row["deadline"] <= now:
        notice(team, path, issue, row, "资源已经轮到本任务，但唤醒未能领取票据。"
               "请检查唤醒记录、执行日志和设备连接后重新排队。",
               rule["employee_id"] if rule else None)
        queue(args, "discard", now, row)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path)
    parser.add_argument("--resource", choices=("desktop", "lab"))
    parser.add_argument("--authorize-as", help="交互登录并保存巡检节点票，本次不处理队列")
    parser.add_argument("--refresh-token", action="store_true", help="巡检时通过正式接口定期续期节点票")
    parser.add_argument("--team-url", required=True)
    parser.add_argument("--token-file", type=Path, required=True)
    parser.add_argument("--space", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--exclusive-property")
    parser.add_argument("--shared-property")
    parser.add_argument("--lock-probe", nargs=argparse.REMAINDER,
                        help="尝试取得实际资源锁后立即释放的命令。成功退出 0。放在最后。")
    parser.add_argument("--shared-lock-probe", type=json.loads,
                        help="共享锁探测命令的 JSON 参数数组")
    args = parser.parse_args()
    if not args.authorize_as and not (args.db and args.resource and args.exclusive_property and args.lock_probe):
        parser.error("巡检需要队列数据库、资源、票据属性和实际锁探测命令")
    if args.resource == "lab" and not (args.shared_property and args.shared_lock_probe):
        parser.error("lab 需要共享票据属性和共享锁探测命令")
    try:
        team = Team(args.team_url, args.token_file)
        if args.authorize_as:
            team.authorize(args.authorize_as, args.project, args.space)
            print("巡检授权已保存。")
            return 0
        if args.refresh_token and time.time() - args.token_file.stat().st_mtime >= 180:
            team.refresh()
    except urllib.error.HTTPError as error:
        print(f"巡检授权或续期失败（HTTP {error.code}），请在巡检终端重新登录。", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError):
        print("无法读取或保存巡检授权，请核对登录入口和节点票目录权限。", file=sys.stderr)
        return 1

    def lock_free(mode):
        command = args.shared_lock_probe if mode == "shared" else args.lock_probe
        return subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              timeout=15, check=False).returncode == 0

    try:
        project = team.request("GET", "/projects/" + urllib.parse.quote(args.project, safe=""))
        if project["space_id"] != args.space:
            raise ValueError("项目不属于配置的团队空间")
    except urllib.error.HTTPError as error:
        print(f"无法访问巡检项目（HTTP {error.code}），请核对节点票和项目权限。", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError):
        print("无法验证巡检项目，请核对 Team 地址、节点票文件和项目配置。", file=sys.stderr)
        return 1
    errors = reconcile(args, team, lock_free, now=int(time.time()))
    for error in errors:
        print(error, file=sys.stderr)
    return int(bool(errors))


if __name__ == "__main__":
    raise SystemExit(main())
