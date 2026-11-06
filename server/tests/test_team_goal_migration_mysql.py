"""目标重做（ADR-0032）和去掉子目标的存量迁移在真 MySQL 上：升级脚本 alter-control-1.6.0-to-1.7.0.sql 的目标段、CP 启动迁移，都可重入。"""

from __future__ import annotations

from typing import Any

import pytest

from awb_cp.control_store import ControlStore
from awb_cp.team.schema_sql import SQL_DIR
from test_mysql_1_1_to_1_2_migration import _connect, _fetch_all, _temporary_database
from test_mysql_util import mysql_from_env  # noqa: F401 - 连库用例标记：连不上 MySQL 时整文件跳过

OLD_GOAL_COLUMNS = (
    ("review_interval_seconds", "BIGINT NULL"), ("require_plan_confirm", "BOOL NOT NULL DEFAULT 1"),
    ("plan", "TEXT NULL"), ("plan_submitted_at", "VARCHAR(40) NULL"), ("plan_confirmed_at", "VARCHAR(40) NULL"),
    ("plan_confirmed_by", "VARCHAR(64) NULL"), ("unchanged_reviews", "INTEGER NOT NULL DEFAULT 0"),
    ("stalled_at", "VARCHAR(40) NULL"), ("next_review_at", "VARCHAR(40) NULL"), ("last_review_at", "VARCHAR(40) NULL"),
    ("due_reminded_at", "VARCHAR(40) NULL"), ("fail_limit", "INTEGER NULL"), ("stop_when", "TEXT NULL"),
    ("consecutive_failures", "INTEGER NOT NULL DEFAULT 0"), ("require_merge_approval", "BOOL NOT NULL DEFAULT 1"),
    ("submitted_at", "VARCHAR(40) NULL"),
)

NEW_GOAL_COLUMNS = ("verifier_confirmed_at", "verifier_confirmed_by", "auto_achieve", "ladder_level",
                    "no_progress", "best_passed", "next_iteration_at", "idle_level", "pending_reasons_json",
                    "verified_at", "last_digest_at", "budget_warned_at", "merge_policy")


def _exec(config: Any, sql: str) -> None:
    connection = _connect(config)
    try:
        with connection.cursor() as cursor:
            cursor.execute(sql)
            while cursor.nextset():
                pass
        connection.commit()
    finally:
        connection.close()


def _make_legacy(config: Any) -> None:
    """新建库再退回 1.6.0 的目标形态（旧列、旧表、旧数据）。"""
    ControlStore(config)
    stmts = [f"ALTER TABLE team_goals DROP COLUMN {c}" for c in NEW_GOAL_COLUMNS]
    stmts += [f"ALTER TABLE team_goal_checks DROP COLUMN {c}" for c in
              ("metric_json", "protects_json", "metric_value", "best_metric")]
    stmts += ["DROP INDEX idx_team_goals_loop ON team_goals"]
    stmts += [f"DROP TABLE {t}" for t in ("team_goal_iterations", "team_goal_check_results", "team_goal_ledger")]
    stmts += [f"ALTER TABLE team_goals ADD COLUMN {c} {d}" for c, d in OLD_GOAL_COLUMNS]
    stmts += ["CREATE INDEX idx_team_goals_review ON team_goals (status, next_review_at)",
              "ALTER TABLE team_goals ADD COLUMN parent_id VARCHAR(64) NULL",
              "CREATE INDEX idx_team_goals_parent ON team_goals (parent_id)"]
    stmts += [f"ALTER TABLE team_goal_updates ADD COLUMN {c} TEXT NULL" for c in
              ("achievements", "next_steps", "risks", "abandoned")]
    stmts += ["ALTER TABLE team_goal_updates ADD COLUMN decisions_json JSON NULL",
              "ALTER TABLE team_goal_updates ADD COLUMN kr_changes_json JSON NULL",
              "CREATE TABLE team_goal_key_results (id VARCHAR(64) PRIMARY KEY, goal_id VARCHAR(64), space_id VARCHAR(64), "
              "name VARCHAR(256), comparator VARCHAR(8), target_value DOUBLE, current_value DOUBLE, unit VARCHAR(32), "
              "position DOUBLE)",
              "CREATE TABLE team_goal_kr_changes (id VARCHAR(64) PRIMARY KEY)"]
    # g2 是 g1 的子目标、g3 是 g2 的子目标，都没设额度
    for gid, status, approval, plan, stop, parent, budget in (
            ("g1", "planning", 1, "1. do it", "", "NULL", "500"), ("g2", "active", 0, "", "API", "'g1'", "NULL"),
            ("g3", "in_review", 1, "", "", "'g2'", "NULL")):
        stmts.append(
            "INSERT INTO team_goals (id, space_id, title, description, status, owner_type, owner_id, proposer_id, "
            "created_by_type, created_by_id, stall_threshold, scope, scope_project_ids_json, constraints, "
            "protected_paths_json, contract_version, revision, created_at, updated_at, require_plan_confirm, plan, "
            "plan_confirmed_at, plan_confirmed_by, submitted_at, stop_when, require_merge_approval, parent_id, "
            "token_budget) VALUES "
            f"('{gid}', 's', 'T', '', '{status}', 'employee', 'e', 'u', 'member', 'u', 3, '', '[]', 'keep API', '[]', "
            f"1, 1, 't', 't', 1, '{plan}', 'c1', 'u', 's1', '{stop}', {approval}, {parent}, {budget})")
    stmts += ["INSERT INTO team_goal_key_results VALUES ('k1', 'g2', 's', 'coverage', 'gte', 95, 96, '%', 0), "
              "('k2', 'g2', 's', 'bugs', 'lte', 0, 3, '', 1)",
              "INSERT INTO team_goal_updates (id, goal_id, space_id, kind, author_type, author_id, content, event, "
              "created_at, achievements, next_steps, abandoned) VALUES ('u1', 'g2', 's', 'report', 'employee', 'e', "
              "'round 1', '', 't', 'wrote tests', 'more', 'mocks'), ('u2', 'g2', 's', 'comment', 'member', 'u', 'hi', "
              "'', 't', '', '', '')"]
    _exec(config, ";\n".join(stmts) + ";")


def _assert_migrated(config: Any) -> None:
    db = config.database
    cols = {r["COLUMN_NAME"] for r in _fetch_all(config, "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE "
                                                         f"TABLE_SCHEMA = '{db}' AND TABLE_NAME = 'team_goals'")}
    assert not cols & {c for c, _ in OLD_GOAL_COLUMNS} and "parent_id" not in cols
    assert {"merge_policy", "pending_reasons_json", "ladder_level"} <= cols
    tables = {r["TABLE_NAME"] for r in _fetch_all(config, "SELECT TABLE_NAME FROM information_schema.TABLES WHERE "
                                                          f"TABLE_SCHEMA = '{db}'")}
    assert {"team_goal_iterations", "team_goal_check_results", "team_goal_ledger"} <= tables
    assert not {"team_goal_key_results", "team_goal_kr_changes"} & tables
    goals = {r["id"]: r for r in _fetch_all(config, "SELECT id, status, merge_policy, verifier_confirmed_at, "
                                                    "constraints, token_budget FROM team_goals")}
    assert [goals[i]["token_budget"] for i in ("g1", "g2", "g3")] == [500, 500, 500]  # 子目标沿用上级的额度
    assert [(goals[i]["status"], goals[i]["merge_policy"]) for i in ("g1", "g2", "g3")] == [
        ("drafting", "approve"), ("running", "gate"), ("verified", "approve")]
    assert goals["g3"]["verifier_confirmed_at"] == "c1"
    assert goals["g2"]["constraints"] == "keep API\nStop and ask when: API"
    checks = _fetch_all(config, "SELECT name, kind, state FROM team_goal_checks WHERE goal_id = 'g2' ORDER BY position")
    assert [(c["name"], c["kind"], c["state"]) for c in checks] == [("coverage >= 95%", "manual", "passed"),
                                                                     ("bugs <= 0", "manual", "pending")]
    ledger = _fetch_all(config, "SELECT goal_id, kind, title, detail FROM team_goal_ledger ORDER BY goal_id")
    assert [(r["goal_id"], r["kind"], r["title"]) for r in ledger] == [("g1", "milestone", "Plan"),
                                                                        ("g2", "attempt", "round 1")]
    assert "Done: wrote tests" in ledger[1]["detail"] and "Dropped: mocks" in ledger[1]["detail"]
    assert [r["kind"] for r in _fetch_all(config, "SELECT kind FROM team_goal_updates")] == ["comment"]


def _goal_block() -> str:
    text = (SQL_DIR / "alter-control-1.6.0-to-1.7.0.sql").read_text(encoding="utf-8")
    start = text.index("-- ---- 目标重做")
    end = text.index("INSERT INTO schema_meta", start)
    return "SET @db := DATABASE();\n" + text[start:end]


@pytest.mark.parametrize("path", ["alter_sql", "startup"])
def test_goal_redesign_migrates_legacy_goals(path: str) -> None:
    with _temporary_database("awb_goal_redesign") as config:
        _make_legacy(config)
        if path == "alter_sql":
            _exec(config, _goal_block())
            _assert_migrated(config)
            _exec(config, _goal_block())  # 可重入
        else:
            ControlStore(config)
            _assert_migrated(config)
            ControlStore(config)  # 可重入
        _assert_migrated(config)
