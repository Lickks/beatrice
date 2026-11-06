"""Team · 数字员工用文档工坊：W-1082。

数字员工在节点上用 beatrice_docs 的 make_docx 写出 docx，再用 beatrice_team 的 attachment_upload 挂到本任务。
[双]：Claude、Codex 各跑一次；要真模型，所以只在周档跑。
"""

from __future__ import annotations

import io
import zipfile

import pytest

from lab import CP_URL, Cp, Node, acc_name, http
from test_team_employees import new_employee, space_with_employees
from test_team_tools import ENGINES, must, new_issue, team, wait_run


@pytest.mark.case("W-1082")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_writes_docx_with_beatrice_docs_and_attaches_it(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w1082")
    fname = f"{secret}.docx"
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space")
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=(
            f"Use the beatrice_docs make_docx tool to write documents/{fname} with the title `{secret}` "
            f"and a markdown body that contains the line `{secret}`. Then use the beatrice_team "
            f"attachment_upload tool with path `documents/{fname}` and issue_id set to this issue. "
            "Do nothing else."))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        got = must(team("GET", f"/issues/{issue['id']}", me))
        blobs = {a["filename"]: a["blob_id"] for a in got["attachments"]}
        assert fname in blobs, f"任务上没挂上 {fname}: {sorted(blobs)}"
        data = http("GET", f"{CP_URL}/team/v1/blobs/{blobs[fname]}", token=me.token).body
        assert data[:2] == b"PK", "下载的不是 zip 容器，不是合法的 docx"
        with zipfile.ZipFile(io.BytesIO(data)) as docx:
            assert secret in docx.read("word/document.xml").decode("utf-8"), "docx 正文里没有暗号"
