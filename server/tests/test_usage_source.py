"""记账来源标签：写进 note 的格式和过滤用的 LIKE 模式必须对得上。

用户可见口径（桌面用量页、5 小时额度）靠 note 里的来源标签把平台内部的辅助调用
排除掉。两边一旦漂开，过滤会**静默失效**——辅助用量重新出现在用户账上、重新啃
用户额度，不报错、没人发现。这条测试把写和读钉在一起。
"""

from __future__ import annotations

import re

from awb_common.store import (
    INTERNAL_ONESHOT_SOURCE,
    USER_TURN_NOTE_LIKE,
    USER_TURN_SOURCE,
    _USER_TURNS_ONLY,
    usage_note,
)


def like(pattern: str, value: str) -> bool:
    """MySQL LIKE 的最小实现：只有 ``%`` 和 ``_`` 是通配符。"""
    rx = "".join(
        "." if ch == "_" else ".*" if ch == "%" else re.escape(ch) for ch in pattern
    )
    return re.fullmatch(rx, value, re.DOTALL) is not None


def matches_user_turn(note: str) -> bool:
    return like(USER_TURN_NOTE_LIKE, note)


def test_user_turn_note_matches() -> None:
    assert matches_user_turn(usage_note(USER_TURN_SOURCE))


def test_user_turn_note_matches_with_session_suffixes() -> None:
    note = usage_note(USER_TURN_SOURCE, "desk_abc", "11111111-2222-3333-4444-555555555555")
    assert matches_user_turn(note)


def test_session_label_follows_engine() -> None:
    """codex 的会话标识是 app-server 的 threadId,不是 Claude 的 --resume uuid。

    标成 ``claude_session=`` 会让管理端照着去查一条不存在的 Claude 会话。
    两种引擎的 note 都必须仍然算用户对话(额度过滤不受标签影响)。
    """
    thread = "11111111-2222-3333-4444-555555555555"
    claude_note = usage_note(USER_TURN_SOURCE, "desk_abc", thread)
    codex_note = usage_note(USER_TURN_SOURCE, "desk_abc", thread, "codex")
    assert f"claude_session={thread}" in claude_note
    assert f"codex_session={thread}" in codex_note
    assert "claude_session" not in codex_note
    assert matches_user_turn(claude_note)
    assert matches_user_turn(codex_note)


def test_oneshot_note_is_excluded() -> None:
    assert not matches_user_turn(usage_note(INTERNAL_ONESHOT_SOURCE))


def test_future_internal_source_is_excluded_by_default() -> None:
    """白名单方向：以后新增的内部来源不用回来改口径就自动被排除。"""
    for source in ("embedding", "memory-review", "cc-mgr-internal"):
        assert not matches_user_turn(usage_note(source)), source


def test_sql_fragment_survives_pymysql_param_formatting() -> None:
    """pymysql 带参数执行前会做一次 Python ``%`` 格式化，裸 ``%`` 会吃掉参数。

    漏了转义不是静默出错而是每次额度检查直接抛，连消息都发不出去。
    """
    sql = "SELECT 1 FROM turns WHERE operator_id = %s" + _USER_TURNS_ONLY
    formatted = sql % ("'op_1'",)  # pymysql.cursors.Cursor.mogrify 的等价操作
    assert formatted.endswith(f"note LIKE '{USER_TURN_NOTE_LIKE}'")
