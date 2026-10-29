"""Team · 续接会话与引擎切换：W-902（[双]：Claude→Codex、Codex→Claude 各跑）。

只经控制面 /team/v1 建团队空间、数字员工、任务、评论，等数字员工在节点上真跑完再读回结果。
W-903（续接号失效自动新开）造不出稳定的失效场景，不写端到端，见用例清单。
"""

from __future__ import annotations

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import lab_model
from test_team_tools import RUN_TIMEOUT, by_employee, comments, must, new_issue, team, team_space, wait_run


@pytest.mark.case("W-902")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("first,second", [("claude", "codex"), ("codex", "claude")])
def test_run_after_engine_switch_starts_a_fresh_session(cp: Cp, me: Node, first: str, second: str) -> None:
    secret = acc_name("w902")
    with team_space(cp, me, first) as (sid, emp):
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"],
                          description="Reply with a one-line comment saying OK using the beatrice_team tools.")
        run1 = wait_run(me, issue["id"], timeout=RUN_TIMEOUT)
        assert run1["status"] == "completed" and run1["engine"] == first, f"首次运行没成功: {run1!r:.400}"

        must(team("PATCH", f"/employees/{emp['id']}", me,
                  {"engine": second, "model": lab_model(me, sid, second)}), "换引擎")
        mention = f"[@{emp['name']}](mention://employee/{emp['id']})"
        must(team("POST", f"/issues/{issue['id']}/comments", me,
                  {"content": f"{mention} reply to this comment with exactly `{secret}`."}), "发评论")
        run2 = wait_run(me, issue["id"], after=1, timeout=RUN_TIMEOUT)
        assert run2["status"] == "completed", f"换引擎后的运行没成功: {run2!r:.400}"
        assert run2["engine"] == second, f"运行用的不是改后的引擎: {run2['engine']}"
        assert "No conversation found" not in (run2.get("error") or "")
        replies = [c for c in by_employee(me, issue["id"], emp) if secret in c["content"]]
        assert replies, f"没有它带暗号的回复: {comments(me, issue['id'])!r:.600}"
