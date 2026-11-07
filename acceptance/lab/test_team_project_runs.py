"""Team · 数字员工在项目资源上真跑：W-82（Git 资源）、W-83（SSH 资源）、W-620/W-621（提交带不带触发人的 Co-authored-by）（[双]：Claude、Codex 各跑）。

只经控制面 /team/v1 建项目、挂资源、派任务；Git 源是节点容器里临时起的 ``git daemon`` bare 仓库，
SSH 资源指向 lab 靶机。要 docker exec 起 git daemon、核对靶机文件，只在测试机上跑。
"""

from __future__ import annotations

import re
import secrets
import subprocess
from collections.abc import Iterator
from contextlib import contextmanager
from io import BytesIO
from zipfile import ZipFile

import pytest

from lab import CP_URL, Cp, Node, acc_name, http, target_sh
from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER
from test_team_tools import ENGINES, must, need_docker, new_issue, team, team_space, wait_run

GIT_CONTAINER = "beatrice-node-a"


def git_sh(script: str) -> str:
    p = subprocess.run(["docker", "exec", GIT_CONTAINER, "sh", "-c", script], capture_output=True, text=True,
                       timeout=60)
    assert p.returncode == 0, f"{script!r} 失败: {p.stdout}{p.stderr}"
    return p.stdout.strip()


def seg(value: str) -> str:
    """分支名一段：小写、非字母数字换成 -、最长 30（照 Multica）。"""
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")[:30].rstrip("-")


@contextmanager
def git_daemon() -> Iterator[tuple[str, str]]:
    """节点容器里起一个可推送的 git daemon，仓库带一个 main 上的初始提交；返回 (git URL, bare 目录)。"""
    port = 19000 + secrets.randbelow(1000)
    base = f"/tmp/{acc_name('git')}"
    bare = f"{base}/repo.git"
    git_sh(f"set -e; mkdir -p {base}/seed && cd {base}/seed && git init -q -b main"
           " && git -c user.name=acc -c user.email=acc@example.invalid commit -q --allow-empty -m init"
           f" && git clone -q --bare {base}/seed {bare}")
    git_sh(f"git daemon --reuseaddr --base-path={base} --export-all --enable=receive-pack --port={port}"
           f" --detach --pid-file={base}/daemon.pid {base}")
    try:
        yield f"git://{GIT_CONTAINER}:{port}/repo.git", bare
    finally:
        git_sh(f"kill $(cat {base}/daemon.pid) 2>/dev/null; rm -rf {base}")


@pytest.mark.case("W-82")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_pushes_task_branch_on_git_resource(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    secret = acc_name("w82")
    with git_daemon() as (url, bare), team_space(cp, me, engine) as (sid, emp):
        main_before = git_sh(f"git --git-dir={bare} rev-parse main")
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        must(team("POST", f"/projects/{project}/resources", me,
                  {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
        issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                          description=(f"In your working directory (the project's Git checkout), create a file named "
                                       f"`{secret}.txt` whose only content is `{secret}`, commit it, and push the "
                                       "current branch to origin. Do nothing else."))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.600}"
        branch = f"agent/{seg(emp['username'])}/{seg(issue['identifier'])}"
        refs = git_sh(f"git --git-dir={bare} for-each-ref --format='%(refname:short)' refs/heads")
        assert branch in refs.split(), f"bare 仓库里没有任务分支 {branch}: {refs}"
        content = git_sh(f"git --git-dir={bare} show {branch}:{secret}.txt")
        assert content.strip() == secret
        assert git_sh(f"git --git-dir={bare} rev-parse main") == main_before, "main 被改了"


@pytest.mark.case("W-1131")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ENGINES)
def test_uploaded_project_reuses_employee_changes_on_next_run(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("upload-reuse")
    with team_space(cp, me, engine) as (sid, emp):
        archive = BytesIO()
        with ZipFile(archive, "w") as zipped:
            zipped.writestr("acc-seed.txt", "initial uploaded content")
        uploaded = http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=archive.getvalue(), token=me.token,
                        headers={"X-Filename": f"{secret}.zip", "Content-Type": "application/zip"})
        assert uploaded.ok, f"上传项目失败: {uploaded.status} {uploaded.body!r:.300}"
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": secret}), "建项目")["id"]
        must(team("POST", f"/projects/{project}/resources", me,
                  {"kind": "awb", "ref": {"source": "upload", "blob_id": uploaded.result["id"]}}), "挂上传资源")
        first = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                          description=f"In your current working directory replace acc-seed.txt with exactly {secret}. Do nothing else.")
        run = wait_run(me, first["id"])
        assert run["status"] == "completed", f"首次运行失败: {run.get('failure_reason')}"
        second = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                           description="Read acc-seed.txt from your current working directory. Reply with its exact content. Do not modify it.")
        reused = wait_run(me, second["id"])
        assert reused["status"] == "completed", f"复用运行失败: {reused.get('failure_reason')}"
        detail = must(team("GET", f"/runs/{reused['id']}", me), "取运行结果")
        assert secret in detail.get("result_output", ""), "后续运行没有读到员工保留的项目内容"


@pytest.mark.case("W-83")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_writes_file_on_ssh_resource(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    secret = acc_name("w83")
    host_id = acc_name("sshhost")
    remote_dir = f"/home/{TARGET_USER}/{secret}"
    assert target_sh(f"mkdir -p {remote_dir}")[0] == 0
    try:
        with team_space(cp, me, engine) as (sid, emp):
            must(team("POST", f"/employees/{emp['id']}/ssh-hosts", me,
                      {"id": host_id, "host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password",
                       "secret": TARGET_PASSWORD}), "登记 SSH 主机")
            project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
            must(team("POST", f"/projects/{project}/resources", me,
                      {"kind": "ssh", "ref": {"host_id": host_id, "dir": remote_dir}}), "挂 SSH 资源")
            issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                              description=(f"Using your SSH tools, on host `{host_id}` write a file "
                                           f"`{remote_dir}/{secret}.txt` whose only content is `{secret}`. "
                                           "Do nothing else."))
            run = wait_run(me, issue["id"])
            assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.600}"
            rc, out = target_sh(f"cat {remote_dir}/{secret}.txt")
            assert rc == 0 and out.strip() == secret, f"靶机上没有写着暗号的文件: {rc} {out!r:.200}"
    finally:
        rc, out = target_sh(f"rm -rf {remote_dir}")
        assert rc == 0, f"清理靶机目录失败: {out}"


def commit_bodies(bare: str, branch: str) -> str:
    """任务分支上相对 main 新增提交的完整提交信息。"""
    return git_sh(f"git --git-dir={bare} log main..{branch} --format=%B")


def push_task(me: Node, sid: str, emp: dict, url: str, secret: str) -> str:
    project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
    must(team("POST", f"/projects/{project}/resources", me,
              {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
    issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                      description=(f"In your working directory (the project's Git checkout), create a file named "
                                   f"`{secret}.txt` whose only content is `{secret}`, commit it with `git commit` "
                                   "(any message), and push the current branch to origin. Do nothing else."))
    run = wait_run(me, issue["id"])
    assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.600}"
    return f"agent/{seg(emp['username'])}/{seg(issue['identifier'])}"


@pytest.mark.case("W-620")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_commit_carries_trigger_co_author(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    who = must(team("GET", "/me", me), "取我的资料")
    with git_daemon() as (url, bare), team_space(cp, me, engine) as (sid, emp):
        branch = push_task(me, sid, emp, url, acc_name("w620"))
        trailer = f"Co-authored-by: {who['display_name']} <{who['username']}@beatrice.invalid>"
        body = commit_bodies(bare, branch)
        assert trailer in body.splitlines(), f"员工的提交里没有触发人的 Co-authored-by: {body!r:.400}"


@pytest.mark.case("W-621")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_commit_has_no_co_author_when_setting_off(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    with git_daemon() as (url, bare), team_space(cp, me, engine) as (sid, emp):
        must(team("PATCH", f"/spaces/{sid}", me, {"settings": {"vcs_co_author": False}}), "关 Co-authored-by")
        branch = push_task(me, sid, emp, url, acc_name("w621"))
        body = commit_bodies(bare, branch)
        assert body.strip() and "Co-authored-by" not in body, f"关了开关，提交里还是有 Co-authored-by: {body!r:.400}"
