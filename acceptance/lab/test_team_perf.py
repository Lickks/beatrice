"""Team · 性能（服务端）：W-960、W-962、W-963。只经控制面 /team/v1 对外接口。

W-960 要数字员工在节点上真跑完（[双]）；W-962、W-963 用临时号 / acc- 空间，不起运行。
"""

from __future__ import annotations

from typing import Any

import pytest

from lab import Cp, Node
from test_team_employees import add_member, must, team
from test_team_issues import new_issue
from test_team_spaces import events, new_space
from test_team_usage import finished_run

PREVIEW_MAX = 400


@pytest.mark.case("W-960")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_run_messages_arrive_as_batched_events(cp: Cp, me: Node, engine: str) -> None:
    with finished_run(cp, me, engine) as (sid, _emp, issue_id, run):
        got = must(team("GET", f"/runs/{run['id']}/messages", me), "读运行消息")
        assert got, "跑完的运行没有消息"
        evs = [e for e in events(me) if e["space_id"] == sid and e["payload"].get("run_id") == run["id"]]
        assert not [e for e in evs if e["type"] == "run:message"], "不该再有逐条的 run:message 事件"
        batches = [e for e in evs if e["type"] == "run:messages"]
        assert batches, "没有收到 run:messages 事件"
        assert len(batches) < len(got) or len(got) == 1, "消息没有合并成批推送"
        assert all(b["payload"]["issue_id"] == issue_id and b["payload"]["messages"] for b in batches)
        pushed = [m["seq"] for b in batches for m in b["payload"]["messages"]]
        assert sorted(pushed) == sorted(set(pushed)) == [m["seq"] for m in got], "事件里的消息和接口读到的不一致"


@pytest.mark.case("W-962")
def test_unread_summary_matches_per_space_unread_count(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as a, new_space(me) as b:
        for space in (a, b):
            add_member(me, space["id"], acct.user_id)
        for n in range(3):
            new_issue(me, a["id"], title=f"acc-a{n}", assignee_type="member", assignee_id=acct.user_id)
        new_issue(me, b["id"], title="acc-b", assignee_type="member", assignee_id=acct.user_id)
        summary = must(team("GET", "/inbox/unread-summary", other), "未读汇总")
        assert (summary.get(a["id"]), summary.get(b["id"])) == (3, 1)
        for space in (a, b):
            count = must(team("GET", f"/spaces/{space['id']}/inbox/unread-count", other), "未读数")["count"]
            assert count == summary[space["id"]]
        item = next(i for i in must(team("GET", f"/spaces/{b['id']}/inbox", other), "列收件箱"))
        must(team("POST", f"/inbox/{item['id']}/read", other), "标已读")
        summary = must(team("GET", "/inbox/unread-summary", other), "未读汇总")
        assert summary.get(a["id"]) == 3 and b["id"] not in summary, "读完的空间不该再出现在汇总里"


@pytest.mark.case("W-963")
def test_issue_lists_carry_description_preview_only(me: Node) -> None:
    long = "段" * 1000
    with new_space(me) as space:
        sid = space["id"]
        issue = new_issue(me, sid, title="acc-long", description=long)
        short = new_issue(me, sid, title="acc-short", description="短描述")
        paths = [f"/spaces/{sid}/issues", f"/spaces/{sid}/issues?group_by=status",
                 f"/spaces/{sid}/my-issues?scope=created"]
        for path in paths:
            got: Any = must(team("GET", path, me), path)
            rows = {i["id"]: i for i in got["issues"]}
            assert {issue["id"], short["id"]} <= set(rows), path
            assert all("description" not in r for r in rows.values()), f"{path} 列表项不该带完整描述"
            assert rows[issue["id"]]["description_preview"] == long[:PREVIEW_MAX], path
            assert rows[short["id"]]["description_preview"] == "短描述", path
        assert must(team("GET", f"/issues/{issue['id']}", me), "任务详情")["description"] == long
