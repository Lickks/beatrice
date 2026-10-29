"""Team 服务端性能改造：运行消息逐条事件、事件中心内存过滤、事件分批清理、未读汇总 SQL 计数。"""

from __future__ import annotations

import json
from datetime import timedelta

from fastapi import APIRouter

from awb_cp.team import models as tm
from awb_cp.team.core import EventHub, iso, now_dt, publish
from awb_cp.team.events import MEMBERSHIP_EVENTS, PRUNE_BATCH, fetch_events, prune_events
from team_harness import TeamHarness
from test_team_runs import enqueue, node, poll, setup


def _events(h: TeamHarness, user: dict, after: int = 0) -> list[dict]:
    return h.client.get(f"/team/v1/events/poll?after={after}", headers=user["headers"]).json()["result"]["events"]


def _started_run(h: TeamHarness):
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    return x, run_id


def test_report_messages_publishes_one_full_event_per_message() -> None:
    h = TeamHarness()
    x, run_id = _started_run(h)
    before = _events(h, x.alice)[-1]["seq"]
    big = "x" * 50000
    node(h, f"runs/{run_id}/messages", {"messages": [
        {"seq": 2, "type": "tool_result", "call_id": "c1", "output": "y" * 8192, "output_truncated": True},
        {"seq": 1, "type": "text", "content": big},
        {"seq": 3, "type": "tool_use", "tool": "Bash", "input": {"cmd": big}},
        {"seq": 4, "type": "tool_use", "tool": "Bash", "input": {"cmd": "ls"}},
    ]})
    events = _events(h, x.alice, before)
    assert [e["type"] for e in events] == ["run:message"] * 4  # 每条新消息一个事件，没有合批事件
    assert [e["payload"]["seq"] for e in events] == [1, 2, 3, 4]
    m1, m2, m3, m4 = (e["payload"] for e in events)
    assert m1["run_id"] == run_id and m1["issue_id"] == "tis" and m1["chat_id"] is None
    assert m1["content"] == big and m3["input"] == {"cmd": big}  # 服务端不再截断
    assert m2["output_truncated"] is True and len(m2["output"]) == 8192 and m2["call_id"] == "c1"
    assert m1["output_truncated"] is False and m4["output_truncated"] is False
    assert set(m1) == {"run_id", "seq", "type", "tool", "call_id", "content", "input", "output",
                       "output_truncated", "created_at", "issue_id", "chat_id"}
    # GET messages 同样带 output_truncated
    r = h.client.get(f"/team/v1/runs/{run_id}/messages?after=0", headers=x.alice["headers"]).json()["result"]
    assert [m["seq"] for m in r] == [1, 2, 3, 4] and [m["output_truncated"] for m in r] == [False, True, False, False]
    assert [m["seq"] for m in h.client.get(f"/team/v1/runs/{run_id}/messages?after=3",
                                           headers=x.alice["headers"]).json()["result"]] == [4]


def test_report_messages_dedupes_by_seq_and_silent_when_nothing_new() -> None:
    h = TeamHarness()
    x, run_id = _started_run(h)
    node(h, f"runs/{run_id}/messages", {"messages": [{"seq": 1, "type": "text", "content": "a"}]})
    head = _events(h, x.alice)[-1]["seq"]
    node(h, f"runs/{run_id}/messages", {"messages": [{"seq": 1, "type": "text", "content": "a"}]})
    node(h, f"runs/{run_id}/messages", {"messages": []})
    assert _events(h, x.alice, head) == []
    node(h, f"runs/{run_id}/messages", {"messages": [{"seq": 1, "type": "text", "content": "a"},
                                                      {"seq": 2, "type": "text", "content": "b"}]})
    new = _events(h, x.alice, head)
    assert [e["payload"]["seq"] for e in new] == [2]


def test_hub_scan_only_wakes_for_my_spaces_or_me_and_fails_open() -> None:
    hub = EventHub()
    v0 = hub.version
    assert hub.scan(v0, {"a"}, "u1") == (False, v0)
    hub.notify({("b", None), ("a", "u2")})  # 别的空间 + 发给别人的
    assert hub.scan(v0, {"a"}, "u1") == (False, 1)
    hub.notify({("a", None)})
    assert hub.scan(v0, {"a"}, "u1") == (True, 2)
    assert hub.scan(1, {"a"}, "u1") == (True, 2)
    assert hub.scan(2, {"a"}, "u1") == (False, 2)
    hub.notify({("z", "u1")})  # 发给我本人
    assert hub.scan(2, set(), "u1") == (True, 3)
    hub.notify(None)  # 不知道落点：当作相关
    assert hub.scan(3, set(), "u1") == (True, 4)
    small = EventHub()
    small.RING = 2  # type: ignore[misc]
    small._ring = type(small._ring)(maxlen=2)
    for _ in range(5):
        small.notify({("b", None)})
    assert small.scan(0, {"a"}, "u1")[0] is True  # 环形记录被冲掉，判断不了就回库
    assert small.scan(4, {"a"}, "u1") == (False, 5)


def test_publish_records_scopes_and_rollback_notifies_nothing() -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    v = h.ctx.hub.version
    with h.ctx.session() as s:
        publish(s, "x:y", {}, space_id="sp1")
        publish(s, "x:z", {}, space_id="sp1", user_id=alice["id"])
    assert h.ctx.hub.scan(v, {"sp1"}, "nobody") == (True, v + 1)
    assert h.ctx.hub.scan(v, {"sp2"}, alice["id"]) == (True, v + 1)
    assert h.ctx.hub.scan(v, {"sp2"}, "nobody") == (False, v + 1)


def test_fetch_events_with_cached_spaces_and_gap_check() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    with h.ctx.session() as s:
        s.add(tm.TeamSpace(id="tsp_1", name="S", slug="s", issue_prefix="S", settings_json={},
                           created_by=alice["id"], created_at="t", updated_at="t"))
        s.add(tm.TeamMember(space_id="tsp_1", user_id=alice["id"], role="owner", created_at="t"))
        publish(s, "issue:created", {}, space_id="tsp_1")
        publish(s, "inbox:new", {}, space_id="tsp_1", user_id=bob["id"])
        publish(s, "issue:updated", {}, space_id="tsp_1")
    got, _ = fetch_events(h.ctx, alice["id"], 0, spaces={"tsp_1"})
    assert [e["type"] for e in got] == ["issue:created", "issue:updated"]
    got, _ = fetch_events(h.ctx, alice["id"], 0, spaces=set())  # 缓存里没有这个空间就看不到
    assert got == []
    # 游标落后且事件已清：默认报 gap；关掉核对就不查
    with h.ctx.session() as s:
        s.query(tm.TeamEvent).filter(tm.TeamEvent.seq <= 2).delete()
    assert fetch_events(h.ctx, alice["id"], 1)[1] is True
    assert fetch_events(h.ctx, alice["id"], 1, check_gap=False)[1] is False
    assert "member:added" in MEMBERSHIP_EVENTS


def test_prune_events_deletes_expired_prefix_in_batches() -> None:
    h = TeamHarness()
    old = iso(now_dt() - timedelta(days=4))
    fresh = iso()
    n_old = PRUNE_BATCH * 2 + 7
    with h.ctx.session() as s:
        s.add_all([tm.TeamEvent(space_id="sp", type="t", payload_json={}, actor_type="system", actor_id="",
                                created_at=old) for _ in range(n_old)])
        s.add_all([tm.TeamEvent(space_id="sp", type="t", payload_json={}, actor_type="system", actor_id="",
                                created_at=fresh) for _ in range(3)])
    assert prune_events(h.ctx) == n_old
    with h.ctx.session() as s:
        assert s.query(tm.TeamEvent).count() == 3
    assert prune_events(h.ctx) == 0


def test_sse_skips_irrelevant_events_without_querying_and_follows_membership(monkeypatch) -> None:
    import asyncio

    from awb_cp.team import events as ev

    h = TeamHarness()
    alice = h.add_user("alice")
    with h.ctx.session() as s:
        for sid in ("sp1", "sp2", "sp3"):
            s.add(tm.TeamSpace(id=sid, name=sid, slug=sid, issue_prefix=sid.upper(), settings_json={},
                               created_by=alice["id"], created_at="t", updated_at="t"))
        s.add(tm.TeamMember(space_id="sp1", user_id=alice["id"], role="owner", created_at="t"))
    calls = []
    real = ev.fetch_events
    monkeypatch.setattr(ev, "fetch_events", lambda *a, **k: (calls.append(1), real(*a, **k))[1])
    router = APIRouter()
    ev.register(router, h.ctx)
    route = next(r for r in router.routes if r.path == "/v1/events")

    class Req:
        async def is_disconnected(self) -> bool:
            return False

    def emit(space_id, user_id=None, etype="issue:updated"):
        with h.ctx.session() as s:
            publish(s, etype, {}, space_id=space_id, user_id=user_id)

    async def main() -> None:
        resp = await route.endpoint(Req(), after=None, authorization=alice["headers"]["Authorization"], last_event_id=None)
        it = resp.body_iterator

        async def frame() -> dict:
            raw = await asyncio.wait_for(it.__anext__(), 5)
            return json.loads(raw.decode().split("data: ", 1)[1])

        assert (await frame())["type"] == "ready"
        task = asyncio.ensure_future(frame())
        await asyncio.sleep(0.3)  # 第一次取（空）已完成，进入等待
        n = len(calls)
        await asyncio.to_thread(emit, "sp2")  # 不是我的空间
        await asyncio.to_thread(emit, "sp3", "someone-else")
        await asyncio.sleep(0.3)
        assert not task.done() and len(calls) == n  # 没有查库
        await asyncio.to_thread(emit, "sp1")
        assert (await task)["space_id"] == "sp1"
        # 被加进 sp3：定向事件到达后重读空间集合，之后 sp3 的事件看得到
        with h.ctx.session() as s:
            s.add(tm.TeamMember(space_id="sp3", user_id=alice["id"], role="member", created_at="t"))
            publish(s, "member:added", {}, space_id="sp3", user_id=alice["id"])
        assert (await asyncio.wait_for(frame(), 5))["type"] == "member:added"
        await asyncio.to_thread(emit, "sp3")
        assert (await asyncio.wait_for(frame(), 5))["space_id"] == "sp3"
        await it.aclose()

    asyncio.run(main())
