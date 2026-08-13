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
    # thinking should not pollute assistant text
    pieces.extend(
        acc.feed_line(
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
    )
    assert "".join(p.text_delta for p in pieces) == "流式OK"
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


def main() -> int:
    test_partial_deltas()
    test_assistant_snapshot_once()
    test_result_fills_when_no_deltas()
    test_plain_fallback()
    test_stream_event_wrapper()
    print("STREAM_PARSE_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
