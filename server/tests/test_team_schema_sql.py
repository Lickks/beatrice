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
