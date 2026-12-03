"""The originating desktop, account, and live run scope the host tool relay."""

import asyncio

import pytest

from fastapi import Request
from httpx2 import ASGITransport, AsyncClient

from awb_cp.team import desktop_host, models as tm
from team_harness import TeamHarness
from test_team_runs import poll, setup
from test_team_solo_tools import SoloEnv
from test_team_wakeups import Env as WakeupEnv

PREFIX = "/team/v1/desktop-host"
DEVICE = "a" * 64
OTHER = "b" * 64
HEADER = "X-Beatrice-Host-Device"


@pytest.mark.parametrize("change", ("none", "edit", "manual", "other_task", "other_employee"))
def test_task_wakeup_keeps_step_and_grants_only_the_registered_desktop_continuation(change):
    e = WakeupEnv()
    try:
        issue = e.issue(status="in_progress")["id"]
        device = desktop_host.sha256_hex(DEVICE)
        original_issue = e.issue()["id"] if change == "other_task" else issue
        token, source = e.run_token(original_issue, context={"desktop_host": device})
        e.set_run(source, workflow_step="todo")
        target = e.employee() if change == "other_employee" else e.emp
        result = e.tool(token, "issue_wakeup_create", {
            "issue_id": issue, "employee_id": target, "kind": "at", "after": "10m",
            "instruction": "finish the original work",
        })
        assert result.status_code == 200, result.text
        wake = result.json()["result"]
        path = f"/issues/{issue}/wakeups/{wake['id']}"
        e.set_run(source, status="completed")
        if change == "edit":
            e.req("PATCH", path + "/instruction", json={
                "revision": wake["revision"], "expected_instruction": "finish the original work",
                "instruction": "changed",
            })
        if change == "manual":
            e.req("POST", path + "/trigger")
        else:
            e.past(wake["id"])
            e.tick()
        (resumed,) = e.runs(issue, trigger_source="wakeup")
        assert resumed.workflow_step == ("in_progress" if change == "other_task" else "todo")
        assert desktop_host.bound_device(resumed) == (device if change == "none" else None)
    finally:
        e.h.close()


@pytest.mark.parametrize(("same_issue", "trusted", "inherits"), [
    (True, True, True), (True, False, False), (False, True, False),
])
def test_issue_handoff_scopes_historical_device_to_trusted_same_issue(same_issue, trusted, inherits):
    e = WakeupEnv()
    try:
        source_issue = e.issue()["id"]
        target_issue = source_issue if same_issue else e.issue()["id"]
        device = desktop_host.sha256_hex(DEVICE)
        e.run_token(source_issue, context={"desktop_host": device})
        target_employee = e.employee()
        with e.h.ctx.session() as session:
            result = e.h.ctx.services["runs"].enqueue(
                session, employee_id=target_employee, trigger_source="mention",
                issue_id=target_issue, originator_user_id=e.alice["id"], issue_host_handoff=trusted,
            )
            child = session.get(tm.TeamRun, result["run_id"])
            assert desktop_host.bound_device(child) == (device if inherits else None)
    finally:
        e.h.close()


def test_desktop_task_wakeup_does_not_join_a_run_from_another_device():
    e = WakeupEnv()
    try:
        issue = e.issue()["id"]
        device = desktop_host.sha256_hex(DEVICE)
        token, source = e.run_token(issue, context={"desktop_host": device})
        response = e.tool(token, "issue_wakeup_create", {
            "issue_id": issue, "kind": "at", "after": "10m", "instruction": "resume on the originating device",
        })
        assert response.status_code == 200, response.text
        e.set_run(source, status="completed")
        with e.h.ctx.session() as session:
            with desktop_host.restore_device(e.alice["id"], desktop_host.sha256_hex(OTHER)):
                e.h.ctx.services["runs"].enqueue(session, employee_id=e.emp, trigger_source="mention",
                                                 issue_id=issue, originator_user_id=e.alice["id"])
        e.past(response.json()["result"]["id"])
        e.tick()
        (resumed,) = e.runs(issue, trigger_source="wakeup")
        assert desktop_host.bound_device(resumed) == device
    finally:
        e.h.close()


def test_solo_tool_propagates_only_the_device_signed_at_issuance():
    env = SoloEnv()
    token = env.h.client.post("/team/v1/me/solo-token", json={"session_id": "device-test"},
                              headers={**env.alice["headers"], HEADER: DEVICE}).json()["result"]["token"]
    created = env.ok(token, "issue_create", {"title": "from desktop", "assignee": "Eve"})
    with env.h.ctx.session() as session:
        run = session.query(tm.TeamRun).filter_by(issue_id=created["id"]).one()
        assert desktop_host.bound_device(run) == desktop_host.sha256_hex(DEVICE)


def test_browser_uses_originating_device_with_host_commands_disabled():
    h = TeamHarness()
    try:
        x = setup(h)
        with h.ctx.session() as session:
            session.get(tm.TeamEmployee, x.emp).host_enabled = False
        origin = {**x.bob["headers"], HEADER: DEVICE}
        other = {**x.bob["headers"], HEADER: OTHER}
        assert h.client.post("/team/v1/issues/tis/rerun", headers=origin).status_code == 200
        run = poll(h)[0]["run"]
        assert run["builtin_tools"]["browser"] and not run["builtin_tools"]["host"]
        h.start_dispatch(run, {})

        async def exercise():
            async with AsyncClient(transport=ASGITransport(app=h.app), base_url="http://test") as client:
                endpoint = "/team/node/v1/desktop-host"
                headers = h.default_node["headers"]
                body = {"token": run["run_token"], "tool": "browser", "method": "tools/call", "params": {
                    "name": "call_tool", "arguments": {"name": "browser", "args": {"action": "tabs"}},
                }}
                wrong_tool = await client.post(endpoint, headers=headers, json={**body, "tool": "host"})
                assert wrong_tool.json()["code"] == "host_employee_disabled"
                offline = await client.post(endpoint, headers=headers, json=body)
                assert offline.json()["code"] == "host_device_offline"
                waiting = asyncio.create_task(client.post(f"{PREFIX}/poll", headers=origin))
                offered = asyncio.create_task(client.post(endpoint, headers=headers, json=body))
                try:
                    request = (await asyncio.wait_for(waiting, 5)).json()["result"]
                    assert request["tool"] == "browser" and request["runId"] == run["run_id"]
                    path = f'{PREFIX}/{request["id"]}'
                    assert (await client.post(f"{path}/prepare", headers=other)).status_code == 404
                    prepared = await client.post(f"{path}/prepare", headers=origin)
                    assert prepared.status_code == 200 and prepared.json()["result"] is None
                    result = {"content": [{"type": "text", "text": "tabs"}]}
                    assert (await client.post(f"{path}/result", headers=origin, json={"result": result})).status_code == 200
                    assert (await asyncio.wait_for(offered, 5)).json()["result"] == result
                finally:
                    waiting.cancel()
                    offered.cancel()
                    await asyncio.gather(waiting, offered, return_exceptions=True)

        asyncio.run(exercise())
    finally:
        h.close()


def test_same_account_cannot_prepare_on_another_device_and_file_ticket_is_scoped():
    h = TeamHarness()
    x = setup(h)
    initiator = {**x.bob["headers"], HEADER: DEVICE}
    other_login = {**x.bob["headers"], HEADER: OTHER}
    employee_owner = {**x.alice["headers"], HEADER: DEVICE}
    queued = h.client.post("/team/v1/issues/tis/rerun", headers=initiator)
    assert queued.status_code == 200, queued.text
    run = poll(h)[0]["run"]
    assert run["builtin_tools"]["host"] is True
    h.start_dispatch(run, {})

    async def exercise():
        async with AsyncClient(transport=ASGITransport(app=h.app), base_url="http://test") as client:
            body = {"token": run["run_token"], "tool": "host", "method": "tools/call", "params": {
                "name": "host_upload", "arguments": {"serverPath": "example.txt", "hostPath": "C:/tmp/example.txt"},
            }}
            offline = await client.post("/team/node/v1/desktop-host", headers=h.default_node["headers"], json=body)
            assert offline.json()["code"] == "host_device_offline"
            waiting = asyncio.create_task(client.post(f"{PREFIX}/poll", headers=initiator))
            offer = asyncio.create_task(client.post("/team/node/v1/desktop-host", headers=h.default_node["headers"], json=body))
            try:
                delivery = await asyncio.wait_for(waiting, 5)
                call = delivery.json()["result"]
                assert call["runId"] == run["run_id"]
                path = f'{PREFIX}/{call["id"]}'
                for headers in (other_login, employee_owner):
                    forbidden = await client.post(f"{path}/prepare", headers=headers)
                    assert forbidden.status_code == 404
                early = await client.post(f"{path}/result", headers=initiator, json={"result": {"content": []}})
                assert early.json()["code"] == "host_call_not_prepared"
                with h.ctx.session() as session:
                    session.get(tm.TeamEmployee, x.emp).host_enabled = False
                disabled = await client.post(f"{path}/prepare", headers=initiator)
                assert disabled.json()["code"] == "host_employee_disabled"
                with h.ctx.session() as session:
                    session.get(tm.TeamEmployee, x.emp).host_enabled = True
                prepared = await client.post(f"{path}/prepare", headers=initiator)
                assert prepared.status_code == 200, prepared.text
                ticket = prepared.json()["result"]["token"]
                claims = h.signer.verifier.verify_desktop_host_file_token(ticket, node_id=h.default_node["id"], mode="read")
                assert (claims["sub"], claims["path"], claims["run_id"]) == (x.emp, "example.txt", run["run_id"])
                assert (await client.post(f"{path}/prepare", headers=initiator)).status_code == 403
                done = await client.post(f"{path}/result", headers=initiator, json={"result": {"content": []}})
                assert done.status_code == 200, done.text
                assert (await offer).json()["result"] == {"content": []}
            finally:
                for task in (waiting, offer):
                    if not task.done():
                        task.cancel()
                        await asyncio.gather(task, return_exceptions=True)

    asyncio.run(exercise())


def test_downloads_share_the_device_with_commands_and_wait_in_order(monkeypatch) -> None:
    e = WakeupEnv()
    node = e.h.default_node
    device = desktop_host.sha256_hex(DEVICE)
    token, run_id = e.run_token(e.issue()["id"], context={"desktop_host": device})
    stopped_token, stopped_id = e.run_token(e.issue()["id"], context={"desktop_host": device})
    for rid in (run_id, stopped_id):
        e.set_run(rid, node_id=node["id"])
    initiator = {**e.alice["headers"], HEADER: DEVICE}
    monkeypatch.setattr(desktop_host, "_DOWNLOAD_QUEUE_CHECK_INTERVAL", 0.01)
    original_check = Request.is_disconnected

    async def exercise():
        queued = {tag: asyncio.Event() for tag in ("second", "stopped", "third")}

        async def is_disconnected(request):
            if tag := request.headers.get("X-Test-Download"):
                queued[tag].set()
            return await original_check(request)

        monkeypatch.setattr(Request, "is_disconnected", is_disconnected)
        async with AsyncClient(transport=ASGITransport(app=e.h.app), base_url="http://test") as client:
            offers = []

            def start(name, arguments, *, tag=None, run_token=token):
                headers = node["headers"] if tag is None else {**node["headers"], "X-Test-Download": tag}
                body = {"token": run_token, "tool": "host", "method": "tools/call", "params": {"name": name, "arguments": arguments}}
                task = asyncio.create_task(client.post("/team/node/v1/desktop-host", headers=headers, json=body))
                offers.append(task)
                return task

            def download(name, **kwargs):
                return start("host_download", {"hostPath": f"C:/fake/{name}", "serverPath": name}, **kwargs)

            async def poll_request():
                response = await asyncio.wait_for(client.post(f"{PREFIX}/poll", headers=initiator), 5)
                assert response.status_code == 200, response.text
                return response.json()["result"]

            async def prepare(request):
                root = f"{PREFIX}/{request['id']}"
                prepared = await client.post(f"{root}/prepare", headers=initiator)
                assert prepared.status_code == 200, prepared.text
                if request["params"]["name"] == "host_download":
                    claims = e.h.signer.verifier.verify_desktop_host_file_token(
                        prepared.json()["result"]["token"], node_id=node["id"], mode="write")
                    assert (claims["run_id"], claims["path"]) == (run_id, request["params"]["arguments"]["serverPath"])
                else:
                    assert prepared.json()["result"] is None

            async def finish(request, pending):
                root = f"{PREFIX}/{request['id']}"
                response = await client.post(f"{root}/result", headers=initiator, json={"result": {"content": []}})
                assert response.status_code == 200, response.text
                assert (await asyncio.wait_for(pending, 5)).status_code == 200

            try:
                connection = asyncio.create_task(poll_request())
                offers.append(connection)
                await asyncio.sleep(0)
                command = start("host_exec", {"command": "pending command"})
                command_request = await connection
                assert command_request["params"]["name"] == "host_exec"
                await prepare(command_request)
                busy = await start("host_exec", {"command": "another command"})
                assert busy.status_code == 409 and busy.json()["code"] == "host_device_busy"

                first = download("first")
                first_request = await poll_request()
                assert first_request["params"]["arguments"]["serverPath"] == "first"
                await prepare(first_request)
                second = download("second", tag="second")
                await asyncio.wait_for(queued["second"].wait(), 5)
                stopped = download("stopped", tag="stopped", run_token=stopped_token)
                await asyncio.wait_for(queued["stopped"].wait(), 5)
                third = download("third", tag="third")
                await asyncio.wait_for(queued["third"].wait(), 5)
                e.set_run(stopped_id, status="cancelled")
                assert (await asyncio.wait_for(stopped, 5)).status_code == 403
                assert not first.done() and not second.done() and not third.done()

                monkeypatch.setattr(desktop_host, "_DOWNLOAD_QUEUE_LIMIT", 3)
                full = await download("full")
                assert full.status_code == 409 and full.json()["code"] == "host_device_busy"
                monkeypatch.setattr(desktop_host, "_DOWNLOAD_QUEUE_LIMIT", 6)
                monkeypatch.setattr(desktop_host, "_DOWNLOAD_QUEUE_TIMEOUT", 0.1)
                expired = await asyncio.wait_for(download("timeout"), 5)
                assert expired.status_code == 409 and expired.json()["code"] == "host_device_busy"

                await finish(first_request, first)
                for name, pending in (("second", second), ("third", third)):
                    request = await poll_request()
                    assert request["params"]["arguments"]["serverPath"] == name
                    await prepare(request)
                    await finish(request, pending)
                assert not command.done()
                await finish(command_request, command)
            finally:
                for pending in offers:
                    if not pending.done():
                        pending.cancel()
                await asyncio.gather(*offers, return_exceptions=True)

    try:
        asyncio.run(exercise())
    finally:
        e.h.close()
