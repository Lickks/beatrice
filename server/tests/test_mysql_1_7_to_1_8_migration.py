"""1.7.x → 1.8.0 的 CP 升级脚本在真 MySQL 上：从 1.7.0 发版时的完整表结构起步，跑完 ``alter-control-1.7.1-to-1.8.0.sql``
（跑两遍验可重入）后，每张表的列和索引与现在的 ``init-schema-control.sql`` 建出来的一致，存量待定决策转成已知事实。

``fixtures/mysql-1.7.0/init-schema-control.sql`` 是 ``release/1.7.0``（f5ca12fb7e）发出去的那份原样，测试不读 Git 历史。
以后谁改了表结构却没往升级脚本里写，这里对不上就会失败。
"""

from __future__ import annotations

import json

import hashlib
from pathlib import Path

from test_mysql_1_1_to_1_2_migration import _connect, _fetch_all, _run_sql_file, _temporary_database
from test_mysql_util import mysql_from_env  # noqa: F401 - 连库用例标记：连不上 MySQL 时整文件跳过

_REPO = Path(__file__).resolve().parents[2]
_SQL_DIR = _REPO / "deploy" / "production" / "sql"
_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "mysql-1.7.0" / "init-schema-control.sql"
_FIXTURE_SHA256 = "bbd56d5c6afa79fd33f410f88d8adae62b21318583ac81b8e07c3cba004fa988"
_ALTER = _SQL_DIR / "alter-control-1.7.1-to-1.8.0.sql"


def test_frozen_1_7_0_schema_matches_release() -> None:
    assert hashlib.sha256(_FIXTURE.read_bytes()).hexdigest() == _FIXTURE_SHA256, "fixture 不再是 release/1.7.0 那份"


def _shape(config) -> dict[str, tuple[set[tuple], set[tuple]]]:
    """每张表的 (列: 名字、类型、可空) 和 (索引: 名字、唯一、列)。不比默认值：给存量行补 NOT NULL 列只能带
    DEFAULT，新建库里不一定有。"""
    db = config.database
    cols: dict[str, set[tuple]] = {}
    for r in _fetch_all(config, "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE "
                                f"FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = '{db}'"):
        cols.setdefault(r["TABLE_NAME"], set()).add((r["COLUMN_NAME"], r["COLUMN_TYPE"], r["IS_NULLABLE"]))
    keys: dict[str, dict[str, list]] = {}
    for r in _fetch_all(config, "SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME "
                                f"FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = '{db}' "
                                "ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX"):
        keys.setdefault(r["TABLE_NAME"], {}).setdefault(r["INDEX_NAME"], [r["NON_UNIQUE"]]).append(r["COLUMN_NAME"])
    return {t: (c, {(name, *v[:1], tuple(v[1:])) for name, v in keys.get(t, {}).items()}) for t, c in cols.items()}


def _exec(config, *sql: str) -> None:
    connection = _connect(config)
    try:
        with connection.cursor() as cursor:
            for stmt in sql:
                cursor.execute(stmt)
        connection.commit()
    finally:
        connection.close()


def test_1_7_0_database_upgrades_to_current_schema() -> None:
    with _temporary_database("beatrice_cp_1_7") as old, _temporary_database("beatrice_cp_now") as now:
        _run_sql_file(old, _FIXTURE)
        _exec(old,
              # 一条回答过的、一条没回答的待定决策，外加「有待定决策」的通知
              "INSERT INTO team_goal_ledger (id, goal_id, space_id, kind, title, detail, status, position, options_json, "
              "default_choice, answer, author_type, author_id, created_at, updated_at) VALUES "
              "('d1', 'g', 's', 'decision', '用哪个库', '', 'open', 0, '[]', 'A', ' B ', 'employee', 'e', 't', 't'), "
              "('d2', 'g', 's', 'decision', '要不要拆', '', 'open', 1, '[]', '拆', '', 'employee', 'e', 't', 't'), "
              "('f1', 'g', 's', 'fact', '已知', '', '', 2, '[]', '', '', 'employee', 'e', 't', 't')",
              "INSERT INTO team_inbox (id, space_id, recipient_id, type, severity, title, body, details_json, created_at) "
              "VALUES ('n1', 's', 'u', 'goal_decision', 'info', 'x', '', '{}', 't'), "
              "('n2', 's', 'u', 'goal_achieved', 'info', 'y', '', '{}', 't')",
              # 负责人提问暂停的目标（ADR-0047 改成在等提出人）
              "INSERT INTO team_goals (id, space_id, title, description, scope, constraints, done_when, stop_if, status, "
              "owner_type, owner_id, proposer_id, created_by_type, created_by_id, pending_reasons_json, paused_at, "
              "pause_reason, pause_detail_json, created_at, updated_at) VALUES "
              "('gq', 's', 'g', '', '', '', 'x', '', 'running', 'employee', 'e', 'u', 'member', 'u', '[]', 't', "
              "'question', '{\"question\": \"删生产表吗？\"}', 't', 't')")
        _run_sql_file(old, _ALTER)
        _run_sql_file(old, _ALTER)  # 可重入
        _run_sql_file(now, _SQL_DIR / "init-schema-control.sql")

        got, want = _shape(old), _shape(now)
        assert set(got) == set(want), (set(want) - set(got), set(got) - set(want))
        for table in want:
            assert got[table][0] == want[table][0], (table, want[table][0] ^ got[table][0])
            assert got[table][1] == want[table][1], (table, want[table][1] ^ got[table][1])

        ledger = {r["id"]: (r["kind"], r["status"], r["title"])
                  for r in _fetch_all(old, "SELECT id, kind, status, title FROM team_goal_ledger")}
        assert ledger == {"d1": ("fact", "", "（原待定决策）用哪个库 → 已回答：B"),
                          "d2": ("fact", "", "（原待定决策）要不要拆 → 按默认：拆"),
                          "f1": ("fact", "", "已知")}
        assert [r["id"] for r in _fetch_all(old, "SELECT id FROM team_inbox")] == ["n2"]
        goal = _fetch_all(old, "SELECT paused_at, pause_reason, wait_json FROM team_goals WHERE id = 'gq'")[0]
        wait = json.loads(goal["wait_json"])
        assert (goal["paused_at"], goal["pause_reason"]) == (None, None)
        assert wait["on"] == [{"type": "member", "id": "u", "ask": "删生产表吗？"}] and wait["woke"] is False
