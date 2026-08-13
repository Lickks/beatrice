"""Parse Claude Code CLI stream-json (NDJSON) lines into AWB turn pieces.

Supports shapes from `claude -p --output-format stream-json --verbose
--include-partial-messages` (Claude Code 2.1.x):

- {"type":"stream_event","event":{"type":"content_block_delta",
   "delta":{"type":"text_delta","text":"..."}}}
- {"type":"stream_event","event":{"type":"content_block_start",
   "content_block":{"type":"tool_use",...}}}
- {"type":"assistant","message":{"content":[{"type":"text","text":"..."}]}}
- {"type":"result","result":"...","session_id":"..."}
- plain text fallback when CLI is not emitting JSON
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any


@dataclass
class StreamPiece:
    text_delta: str = ""
    tool: dict[str, Any] | None = None
    session_id: str | None = None
    final_text: str | None = None
    error: str | None = None
    raw_type: str | None = None


@dataclass
class StreamAccumulator:
    """Stateful parser: de-dupes full assistant snapshots vs partial deltas."""

    text_parts: list[str] = field(default_factory=list)
    emitted_assistant_snapshots: set[str] = field(default_factory=set)
    session_id: str | None = None
    final_text: str | None = None
    last_error: str | None = None
    saw_json: bool = False
    saw_partial_text: bool = False

    @property
    def text(self) -> str:
        if self.final_text is not None and self.final_text.strip():
            # Prefer streamed partials when they already cover the answer.
            streamed = "".join(self.text_parts).strip()
            if streamed and (
                streamed == self.final_text.strip()
                or self.final_text.strip() in streamed
                or streamed in self.final_text.strip()
            ):
                return streamed or self.final_text.strip()
            if not streamed:
                return self.final_text.strip()
            return streamed
        return "".join(self.text_parts).strip()

    def feed_line(self, line: str) -> list[StreamPiece]:
        raw = (line or "").rstrip("\n")
        if not raw.strip():
            return []

        s = raw.strip()
        if not (s.startswith("{") and s.endswith("}")):
            if s.startswith("data:"):
                s = s[5:].strip()
                if s.startswith("{") and s.endswith("}"):
                    return self._feed_json_str(s)
            self.text_parts.append(raw if raw.endswith("\n") else raw + "\n")
            return [StreamPiece(text_delta=raw if raw.endswith("\n") else raw + "\n", raw_type="plain")]

        return self._feed_json_str(s)

    def _feed_json_str(self, s: str) -> list[StreamPiece]:
        try:
            obj = json.loads(s)
        except json.JSONDecodeError:
            self.text_parts.append(s + "\n")
            return [StreamPiece(text_delta=s + "\n", raw_type="plain")]
        if not isinstance(obj, dict):
            return []
        self.saw_json = True
        return self._feed_obj(obj)

    def _feed_obj(self, obj: dict[str, Any]) -> list[StreamPiece]:
        out: list[StreamPiece] = []
        etype = str(obj.get("type") or "")
        sid = _pick_session_id(obj)
        if sid:
            self.session_id = sid

        # Claude Code 2.x: real token stream is nested under stream_event.event
        if etype == "stream_event":
            ev = obj.get("event")
            if isinstance(ev, dict):
                nested = dict(ev)
                if "session_id" not in nested and sid:
                    nested["session_id"] = sid
                return self._feed_obj(nested)
            return out

        # system/status/init — capture session_id only
        if etype == "system":
            return out

        # Token / partial deltas (top-level or unwrapped stream_event)
        delta = obj.get("delta")
        if isinstance(delta, dict):
            dty = str(delta.get("type") or "")
            if dty in ("text_delta", "input_text_delta", "text") or (
                "text" in delta and dty not in ("thinking_delta", "signature_delta")
            ):
                t = delta.get("text")
                if isinstance(t, str) and t:
                    self.saw_partial_text = True
                    self.text_parts.append(t)
                    out.append(StreamPiece(text_delta=t, session_id=sid, raw_type=etype or "delta"))
                    return out
            # ignore thinking_delta for assistant bubble (keeps UI clean)
            if dty in ("thinking_delta", "signature_delta"):
                return out

        if etype in ("content_block_delta", "message_delta"):
            t = obj.get("text")
            if isinstance(t, str) and t:
                self.saw_partial_text = True
                self.text_parts.append(t)
                out.append(StreamPiece(text_delta=t, session_id=sid, raw_type=etype))
            return out

        if etype == "content_block_start":
            block = obj.get("content_block")
            if isinstance(block, dict):
                bty = str(block.get("type") or "")
                if bty in ("tool_use", "tool_call", "function_call", "server_tool_use"):
                    out.append(
                        StreamPiece(
                            tool={
                                "name": block.get("name") or block.get("tool_name") or "tool",
                                "id": block.get("id") or block.get("tool_use_id"),
                                "input": block.get("input") or block.get("arguments") or {},
                            },
                            session_id=sid,
                            raw_type="tool_use",
                        )
                    )
            return out

        # Full assistant message snapshot (non-partial / end of block)
        if etype in ("assistant", "message"):
            msg = obj.get("message") if isinstance(obj.get("message"), dict) else obj
            texts, tools = _content_blocks(msg.get("content") if isinstance(msg, dict) else None)
            joined = "".join(texts)
            # If partials already streamed the same text, skip re-emit.
            if joined and joined not in self.emitted_assistant_snapshots:
                so_far = "".join(self.text_parts)
                if self.saw_partial_text and so_far and (
                    joined == so_far or joined in so_far or so_far in joined
                ):
                    self.emitted_assistant_snapshots.add(joined)
                elif so_far and joined.startswith(so_far):
                    add = joined[len(so_far) :]
                    if add:
                        self.text_parts.append(add)
                        out.append(StreamPiece(text_delta=add, session_id=sid, raw_type=etype))
                    self.emitted_assistant_snapshots.add(joined)
                elif not so_far:
                    self.text_parts.append(joined)
                    out.append(StreamPiece(text_delta=joined, session_id=sid, raw_type=etype))
                    self.emitted_assistant_snapshots.add(joined)
                else:
                    if joined not in so_far:
                        # divergent snapshot — keep partials, don't double dump full
                        pass
                    self.emitted_assistant_snapshots.add(joined)
            for tool in tools:
                out.append(StreamPiece(tool=tool, session_id=sid, raw_type="tool_use"))
            return out

        if etype in ("tool_use", "tool_call"):
            tool = {
                "name": obj.get("name") or obj.get("tool_name") or "tool",
                "id": obj.get("id") or obj.get("tool_use_id"),
                "input": obj.get("input") or obj.get("arguments") or {},
            }
            out.append(StreamPiece(tool=tool, session_id=sid, raw_type=etype))
            return out

        if etype in ("tool_result", "user", "content_block_stop", "message_stop", "message_start"):
            return out

        if etype in ("result", "final", "completion"):
            result_text = obj.get("result")
            if not isinstance(result_text, str):
                result_text = obj.get("text") if isinstance(obj.get("text"), str) else None
            if isinstance(result_text, str):
                self.final_text = result_text
            if self.final_text and not self.text_parts:
                self.text_parts.append(self.final_text)
                out.append(
                    StreamPiece(
                        text_delta=self.final_text,
                        final_text=self.final_text,
                        session_id=sid or self.session_id,
                        raw_type=etype,
                    )
                )
            else:
                out.append(
                    StreamPiece(
                        final_text=self.final_text,
                        session_id=sid or self.session_id,
                        raw_type=etype,
                    )
                )
            err = obj.get("error") or obj.get("is_error")
            if err and err is not False:
                msg = err if isinstance(err, str) else str(obj.get("error") or "claude result error")
                self.last_error = msg
                out.append(StreamPiece(error=msg, session_id=sid, raw_type=etype))
            return out

        if etype in ("error", "exception"):
            msg = str(obj.get("error") or obj.get("message") or obj.get("detail") or "claude error")
            self.last_error = msg
            out.append(StreamPiece(error=msg, session_id=sid, raw_type=etype))
            return out

        # Unknown JSON: try generic text fields (avoid dumping huge system blobs)
        if etype not in ("progress", "status"):
            for key in ("text",):
                val = obj.get(key)
                if isinstance(val, str) and val.strip():
                    self.text_parts.append(val)
                    out.append(StreamPiece(text_delta=val, session_id=sid, raw_type=etype or "unknown"))
                    break
        return out


def _pick_session_id(obj: dict[str, Any]) -> str | None:
    for key in ("session_id", "sessionId", "resume_id", "resumeId"):
        v = obj.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()
    data = obj.get("data")
    if isinstance(data, dict):
        for key in ("session_id", "sessionId"):
            v = data.get(key)
            if isinstance(v, str) and v.strip():
                return v.strip()
    event = obj.get("event")
    if isinstance(event, dict):
        for key in ("session_id", "sessionId"):
            v = event.get(key)
            if isinstance(v, str) and v.strip():
                return v.strip()
    return None


def _content_blocks(content: Any) -> tuple[list[str], list[dict[str, Any]]]:
    texts: list[str] = []
    tools: list[dict[str, Any]] = []
    if isinstance(content, str):
        if content:
            texts.append(content)
        return texts, tools
    if not isinstance(content, list):
        return texts, tools
    for block in content:
        if not isinstance(block, dict):
            if isinstance(block, str) and block:
                texts.append(block)
            continue
        bty = str(block.get("type") or "")
        if bty in ("text", "output_text", "input_text") or ("text" in block and bty not in ("thinking",)):
            if bty == "thinking":
                continue
            t = block.get("text")
            if isinstance(t, str) and t:
                texts.append(t)
        elif bty in ("tool_use", "tool_call", "function_call", "server_tool_use"):
            tools.append(
                {
                    "name": block.get("name") or block.get("tool_name") or "tool",
                    "id": block.get("id") or block.get("tool_use_id"),
                    "input": block.get("input") or block.get("arguments") or {},
                }
            )
    return texts, tools
