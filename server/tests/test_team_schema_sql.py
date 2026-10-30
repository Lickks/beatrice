"""生产 SQL 里 Team 表的生成段必须与 ORM 一致（改了 models 跑 `python -m awb_cp.team.schema_sql --write`）。"""

from __future__ import annotations

from awb_cp.team.schema_sql import BEGIN, END, SQL_DIR, TARGETS, render


def test_generated_team_tables_match_orm() -> None:
    block = render()
    for name in TARGETS:
        text = (SQL_DIR / name).read_text(encoding="utf-8")
        start = text.index(BEGIN)
        end = text.index(END) + len(END) + 1
        assert text[start:end] == block, f"{name} 的 Team 表段落后于 ORM，跑 python -m awb_cp.team.schema_sql --write"


def test_startup_drops_retired_team_employee_custom_args_column() -> None:
    """预发布库上的 team_employees.custom_args_json 启动时删掉（ORM 已没有这一列）。"""
    from sqlalchemy import create_engine, inspect, text
    from awb_cp.control_store import ControlStore

    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        conn.execute(text("ALTER TABLE team_employees ADD COLUMN custom_args_json JSON"))
        conn.execute(text("INSERT INTO team_employee_revisions (id, space_id, employee_id, actor_type, actor_id,"
                          " action, field, created_at) VALUES ('r1', 's', 'e', 'member', 'u', 'update',"
                          " 'custom_args', 't'), ('r2', 's', 'e', 'member', 'u', 'update', 'model', 't')"))
    ControlStore(engine=engine)
    assert "custom_args_json" not in {c["name"] for c in inspect(engine).get_columns("team_employees")}
    with engine.connect() as conn:
        assert conn.execute(text("SELECT id FROM team_employee_revisions")).scalars().all() == ["r2"]
    ControlStore(engine=engine)  # 可重入

