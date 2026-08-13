#!/usr/bin/env python3
"""Unit tests for stream-json accumulator (no server boot)."""

from __future__ import annotations

import json
import sys
from pathlib import Path

_SERVER = Path(__file__).resolve().parent
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_server.stream_parse import StreamAccumulator  # noqa: E402


def test_partial_deltas() -> None:
    acc = StreamAccumulator()
    pieces = []
    for ch in ["你", "好", "，", "世界"]:
        line = json.dumps(
            {"type": "content_block_delta", "delta": {"type": "text_delta", "text": ch}}
        )
        pieces.extend(acc.feed_line(line))
    assert "".join(p.text_delta for p in pieces) == "你好，世界"
    assert acc.text == "你好，世界"


def test_assistant_snapshot_once() -> None:
    acc = StreamAccumulator()
    line = json.dumps(
        {
            "type": "assistant",
            "message": {
                "content": [{"type": "text", "text": "hello full"}],
            },
            "session_id": "sess_real_1",
        }
    )
    p1 = acc.feed_line(line)
    p2 = acc.feed_line(line)
    assert sum(1 for p in p1 if p.text_delta) == 1
    assert sum(1 for p in p2 if p.text_delta) == 0
    assert acc.session_id == "sess_real_1"
    assert acc.text == "hello full"


def test_result_fills_when_no_deltas() -> None:
    acc = StreamAccumulator()
    line = json.dumps(
        {
            "type": "result",
            "result": "only-final",
            "session_id": "sid2",
            "is_error": False,
        }
    )
    pieces = acc.feed_line(line)
    assert acc.text == "only-final"
    assert acc.session_id == "sid2"
    assert any(p.text_delta == "only-final" for p in pieces)


def test_result_usage_extracted() -> None:
    acc = StreamAccumulator()
    line = json.dumps(
        {
            "type": "result",
            "result": "done",
            "session_id": "s_usage",
            "total_cost_usd": 0.0123,
            "usage": {
                "input_tokens": 1200,
                "output_tokens": 300,
                "cache_read_input_tokens": 4000,
                "cache_creation_input_tokens": 500,
            },
            "modelUsage": {
                "claude-sonnet-5": {
                    "inputTokens": 1200,
                    "outputTokens": 300,
                    "costUSD": 0.0123,
                    "contextWindow": 200000,
                }
            },
        }
    )
    pieces = acc.feed_line(line)
    assert acc.result_usage == {
        "input_tokens": 1200,
        "output_tokens": 300,
        "cache_read_input_tokens": 4000,
        "cache_creation_input_tokens": 500,
    }
    assert acc.total_cost_usd == 0.0123
    assert acc.model_usage["claude-sonnet-5"]["contextWindow"] == 200000
    # every result piece carries the aggregate for the client to read
    assert pieces and pieces[0].result_usage == acc.result_usage
    assert pieces[0].total_cost_usd == 0.0123


def test_live_usage_from_message_delta() -> None:
    acc = StreamAccumulator()
    pieces = acc.feed_line(
        json.dumps(
            {
                "type": "stream_event",
                "session_id": "s_delta",
                "event": {
                    "type": "message_delta",
                    "usage": {
                        "input_tokens": 900,
                        "output_tokens": 150,
                        "cache_read_input_tokens": 3000,
                    },
                },
            }
        )
    )
    usage_pieces = [p for p in pieces if p.usage]
    assert len(usage_pieces) == 1
    assert usage_pieces[0].usage["input_tokens"] == 900
    assert usage_pieces[0].usage["cache_read_input_tokens"] == 3000


def test_live_usage_from_message_start() -> None:
    acc = StreamAccumulator()
    pieces = acc.feed_line(
        json.dumps(
            {
                "type": "stream_event",
                "event": {
                    "type": "message_start",
                    "message": {"role": "assistant", "usage": {"input_tokens": 42}},
                },
            }
        )
    )
    usage_pieces = [p for p in pieces if p.usage]
    assert len(usage_pieces) == 1
    assert usage_pieces[0].usage["input_tokens"] == 42


def test_plain_fallback() -> None:
    acc = StreamAccumulator()
    pieces = acc.feed_line("not-json-line")
    assert pieces and pieces[0].text_delta.startswith("not-json-line")
    assert "not-json-line" in acc.text


def test_stream_event_wrapper() -> None:
    """Claude Code 2.x nests deltas under type=stream_event.event."""
    acc = StreamAccumulator()
    pieces = []
    for ch in ["流", "式", "OK"]:
        line = json.dumps(
            {
                "type": "stream_event",
                "session_id": "sess_wrap",
                "event": {
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": {"type": "text_delta", "text": ch},
                },
            }
        )
        pieces.extend(acc.feed_line(line))
    # thinking must not pollute assistant text, but should emit thinking pieces
    think_pieces = acc.feed_line(
        json.dumps(
            {
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "delta": {"type": "thinking_delta", "thinking": "secret"},
                },
            }
        )
    )
    pieces.extend(think_pieces)
    assert "".join(p.text_delta for p in pieces) == "流式OK"
    assert any(p.thinking and p.thinking.get("stage") == "start" for p in think_pieces)
    assert any(
        p.thinking and p.thinking.get("stage") == "delta" and p.thinking.get("text") == "secret"
        for p in think_pieces
    )
    assert acc.session_id == "sess_wrap"
    assert acc.saw_partial_text is True
    # later assistant snapshot should not re-emit
    p2 = acc.feed_line(
        json.dumps(
            {
                "type": "assistant",
                "message": {"content": [{"type": "text", "text": "流式OK"}]},
            }
        )
    )
    assert sum(1 for p in p2 if p.text_delta) == 0


def test_thinking_final_from_assistant() -> None:
    acc = StreamAccumulator()
    pieces = acc.feed_line(
        json.dumps(
            {
                "type": "assistant",
                "uuid": "msg-1",
                "message": {
                    "id": "msg-1",
                    "model": "claude-sonnet",
                    "content": [
                        {"type": "thinking", "thinking": "plan first"},
                        {"type": "text", "text": "hello"},
                        {
                            "type": "tool_use",
                            "id": "toolu_1",
                            "name": "Read",
                            "input": {"file_path": "/a"},
                        },
                    ],
                },
                "session_id": "s_th",
            }
        )
    )
    assert any(
        p.thinking and p.thinking.get("stage") == "final" and p.thinking.get("text") == "plan first"
        for p in pieces
    )
    assert any(p.text_delta == "hello" for p in pieces)
    tools = [p.tool for p in pieces if p.tool]
    assert tools and tools[0]["name"] == "Read"
    metas = [p.agent_meta for p in pieces if p.agent_meta]
    assert any(m and m.get("model") == "claude-sonnet" for m in metas)


def test_parent_tool_use_id_on_tool() -> None:
    acc = StreamAccumulator()
    pieces = acc.feed_line(
        json.dumps(
            {
                "type": "stream_event",
                "parent_tool_use_id": "parent_agent_1",
                "event": {
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": {
                        "type": "tool_use",
                        "id": "child_tool_1",
                        "name": "Bash",
                        "input": {},
                    },
                },
            }
        )
    )
    pieces.extend(
        acc.feed_line(
            json.dumps(
                {
                    "type": "stream_event",
                    "parent_tool_use_id": "parent_agent_1",
                    "event": {
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {
                            "type": "input_json_delta",
                            "partial_json": '{"command":"ls"}',
                        },
                    },
                }
            )
        )
    )
    pieces.extend(
        acc.feed_line(
            json.dumps(
                {
                    "type": "stream_event",
                    "parent_tool_use_id": "parent_agent_1",
                    "event": {"type": "content_block_stop", "index": 0},
                }
            )
        )
    )
    tools = [p for p in pieces if p.tool]
    assert len(tools) == 1
    assert tools[0].tool["parent_tool_use_id"] == "parent_agent_1"
    assert tools[0].agent_meta and tools[0].agent_meta.get("parentUuid") == "parent_agent_1"
    assert tools[0].tool["input"]["command"] == "ls"


def test_system_task_started() -> None:
    acc = StreamAccumulator()
    pieces = acc.feed_line(
        json.dumps(
            {
                "type": "system",
                "subtype": "task_started",
                "task_id": "t1",
                "tool_use_id": "agent_tool_1",
                "description": "Scout repo",
                "prompt": "find bugs",
                "task_type": "local_agent",
            }
        )
    )
    tasks = [p.agent_task for p in pieces if p.agent_task]
    assert len(tasks) == 1
    assert tasks[0]["taskId"] == "t1"
    assert tasks[0]["parentToolUseId"] == "agent_tool_1"
    assert tasks[0]["status"] == "running"
    assert tasks[0]["title"] == "Scout repo"


def main() -> int:
    test_partial_deltas()
    test_assistant_snapshot_once()
    test_result_fills_when_no_deltas()
    test_result_usage_extracted()
    test_live_usage_from_message_delta()
    test_live_usage_from_message_start()
    test_plain_fallback()
    test_stream_event_wrapper()
    test_thinking_final_from_assistant()
    test_parent_tool_use_id_on_tool()
    test_system_task_started()
    print("STREAM_PARSE_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
