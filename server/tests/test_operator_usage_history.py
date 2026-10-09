"""operator_usage 的 history 口径：桌面「设置 → 用量历史」按引擎、按会话的两组数据。"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

from awb_common.store.usage import INTERNAL_ONESHOT_SOURCE

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from test_mysql_util import store_for_test  # noqa: E402


def test_history_按引擎与按会话出数_不含内部辅助调用() -> None:
    store = store_for_test(Path(tempfile.mkdtemp(prefix="awb-usage-history-")) / "ops")
    op = store.create_operator("usagehistory", "UsageHistory")
    ws = store.create_workspace(op, "default")
    cc = store.create_session(operator=op, workspace=ws, title="claude 任务", engine="claude")
    cx = store.create_session(operator=op, workspace=ws, title="codex 任务", engine="codex")
    store.record_usage(op, input_tokens=100, output_tokens=10, cache_read_tokens=5,
                       model="claude-x[1m]", session_id=cc["id"], resume_id="uuid-cc")
    store.record_usage(op, input_tokens=40, model="gpt-y", session_id=cx["id"], resume_id="thread-cx")
    store.record_usage(op, input_tokens=9000, source=INTERNAL_ONESHOT_SOURCE, engine="codex")

    data = store.operator_usage("usagehistory", days=280, slim=True, history=True)
    assert data is not None

    by_engine = {(r["engine"], r["model"]): r["total_tokens"] for r in data["daily_by_engine_model"]}
    assert by_engine == {("claude", "claude-x"): 115, ("codex", "gpt-y"): 40}

    tasks = {t["session_id"]: t for t in data["tasks"]}
    assert set(tasks) == {cc["id"], cx["id"]}
    assert tasks[cc["id"]]["title"] == "claude 任务"
    assert tasks[cc["id"]]["model"] == "claude-x"
    assert tasks[cx["id"]]["engine"] == "codex"
    assert tasks[cx["id"]]["resume_id"] == "thread-cx"
    assert tasks[cx["id"]]["last_active_at"]
    assert {(r["session_id"], r["total_tokens"]) for r in data["task_daily"]} == {
        (cc["id"], 115), (cx["id"], 40),
    }

    # 不带 history 时载荷保持原样，旧客户端口径不变。
    plain = store.operator_usage("usagehistory", days=30, slim=True)
    assert not {"daily_by_engine_model", "task_daily", "tasks"} & set(plain)
