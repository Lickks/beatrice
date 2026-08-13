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
    tool_result: dict[str, Any] | None = None
    session_id: str | None = None
    final_text: str | None = None
    error: str | None = None
    raw_type: str | None = None
    # Live per-API-call usage (message_start / message_delta): input/output/cache
    # token deltas. Forwarded to the client as SSE `usage` events so the desktop
    # can update tokenUsage / contextTokens while a turn is still streaming.
    usage: dict[str, Any] | None = None
    # Final result aggregate (from `result`): authoritative turn-end usage,
    # cumulative subprocess cost and per-model usage (incl. contextWindow).
    result_usage: dict[str, Any] | None = None
    total_cost_usd: float | None = None
    model_usage: dict[str, Any] | None = None


@dataclass
class StreamAccumulator:
    """Stateful parser: de-dupes full assistant snapshots vs partial deltas."""

    text_parts: list[str] = field(default_factory=list)
    emitted_assistant_snapshots: set[str] = field(default_factory=set)
    emitted_tool_ids: set[str] = field(default_factory=set)
    emitted_tool_fingerprints: set[str] = field(default_factory=set)
    pending_tools: dict[str, dict[str, Any]] = field(default_factory=dict)
    session_id: str | None = None
    final_text: str | None = None
    last_error: str | None = None
    saw_json: bool = False
    saw_partial_text: bool = False
    # Final `result` aggregate (authoritative turn-end usage) + subprocess cost.
    result_usage: dict[str, Any] | None = None
    total_cost_usd: float | None = None
    model_usage: dict[str, Any] | None = None
    duration_ms: float | None = None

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
            if dty in ("input_json_delta", "tool_input_delta"):
                partial_json = delta.get("partial_json") or delta.get("text")
                block_id = str(obj.get("index") if obj.get("index") is not None else "")
                if isinstance(partial_json, str) and block_id in self.pending_tools:
                    current = str(self.pending_tools[block_id].get("partial_json") or "")
                    self.pending_tools[block_id]["partial_json"] = current + partial_json
                return out

        if etype in ("content_block_delta", "message_delta"):
            t = obj.get("text")
            if isinstance(t, str) and t:
                self.saw_partial_text = True
                self.text_parts.append(t)
                out.append(StreamPiece(text_delta=t, session_id=sid, raw_type=etype))
            # Claude Code streams per-API-call usage on message_delta (same shape
            # as the SDK): use it for the live token/context counter on the client.
            usage = obj.get("usage")
            if isinstance(usage, dict) and usage:
                out.append(StreamPiece(usage=_pick_usage(usage), session_id=sid, raw_type=etype))
            return out

        if etype == "content_block_start":
            block = obj.get("content_block")
            if isinstance(block, dict):
                bty = str(block.get("type") or "")
                if bty in ("tool_use", "tool_call", "function_call", "server_tool_use"):
                    tool = {
                        "name": block.get("name") or block.get("tool_name") or "tool",
                        "id": block.get("id") or block.get("tool_use_id"),
                        "input": block.get("input") or block.get("arguments") or {},
                    }
                    index_key = str(obj.get("index") if obj.get("index") is not None else "")
                    if index_key:
                        # Claude streams tool input as later input_json_delta frames.
                        # Delay UI emission until content_block_stop so the row is
                        # created once with its real arguments.
                        self.pending_tools[index_key] = {**tool, "partial_json": ""}
                    elif self._mark_tool_once(tool):
                        out.append(
                            StreamPiece(
                                tool=tool,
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
                if self._mark_tool_once(tool):
                    out.append(StreamPiece(tool=tool, session_id=sid, raw_type="tool_use"))
            return out

        if etype in ("tool_use", "tool_call"):
            tool = {
                "name": obj.get("name") or obj.get("tool_name") or "tool",
                "id": obj.get("id") or obj.get("tool_use_id"),
                "input": obj.get("input") or obj.get("arguments") or {},
            }
            if self._mark_tool_once(tool):
                out.append(StreamPiece(tool=tool, session_id=sid, raw_type=etype))
            return out

        if etype == "tool_result":
            tool_use_id = obj.get("tool_use_id") or obj.get("toolUseId")
            content = obj.get("content")
            if isinstance(content, list):
                content = "\n".join(
                    str(block.get("text") or "")
                    for block in content
                    if isinstance(block, dict) and block.get("text")
                )
            if not isinstance(content, str):
                content = str(obj.get("result") or obj.get("output") or "")
            out.append(
                StreamPiece(
                    tool_result={
                        "tool_use_id": str(tool_use_id or ""),
                        "content": content,
                        "is_error": bool(obj.get("is_error") or obj.get("isError")),
                    },
                    session_id=sid,
                    raw_type=etype,
                )
            )
            return out

        if etype == "content_block_stop":
            index_key = str(obj.get("index") if obj.get("index") is not None else "")
            pending = self.pending_tools.pop(index_key, None)
            if pending:
                raw_json = str(pending.pop("partial_json", "") or "")
                if raw_json:
                    try:
                        pending["input"] = json.loads(raw_json)
                    except json.JSONDecodeError:
                        pending["input"] = {"raw": raw_json}
                if self._mark_tool_once(pending):
                    out.append(
                        StreamPiece(
                            tool=pending,
                            session_id=sid,
                            raw_type="tool_use",
                        )
                    )
            return out

        if etype == "user":
            msg = obj.get("message") if isinstance(obj.get("message"), dict) else obj
            content = msg.get("content") if isinstance(msg, dict) else None
            if isinstance(content, list):
                for block in content:
                    if not isinstance(block, dict) or block.get("type") != "tool_result":
                        continue
                    result_content = block.get("content")
                    if isinstance(result_content, list):
                        result_content = "\n".join(
                            str(item.get("text") or "")
                            for item in result_content
                            if isinstance(item, dict) and item.get("text")
                        )
                    if not isinstance(result_content, str):
                        result_content = str(result_content or "")
                    out.append(
                        StreamPiece(
                            tool_result={
                                "tool_use_id": str(block.get("tool_use_id") or ""),
                                "content": result_content,
                                "is_error": bool(block.get("is_error")),
                            },
                            session_id=sid,
                            raw_type="tool_result",
                        )
                    )
            return out

        if etype == "message_start":
            # message_start often carries input_tokens (esp. via proxy gateways) —
            # use as a live usage baseline alongside message_delta deltas.
            usage = obj.get("usage")
            if not isinstance(usage, dict):
                msg = obj.get("message")
                usage = msg.get("usage") if isinstance(msg, dict) else None
            if isinstance(usage, dict) and usage:
                out.append(StreamPiece(usage=_pick_usage(usage), session_id=sid, raw_type=etype))
            return out

        if etype == "message_stop":
            return out

        if etype in ("result", "final", "completion"):
            result_text = obj.get("result")
            if not isinstance(result_text, str):
                result_text = obj.get("text") if isinstance(obj.get("text"), str) else None
            if isinstance(result_text, str):
                self.final_text = result_text
            # Authoritative turn-end usage: aggregate input/output/cache tokens,
            # subprocess-cumulative cost and per-model usage (incl. contextWindow).
            usage = obj.get("usage")
            if isinstance(usage, dict) and usage:
                self.result_usage = _pick_usage(usage)
            cost = obj.get("total_cost_usd")
            if isinstance(cost, (int, float)) and not isinstance(cost, bool):
                self.total_cost_usd = float(cost)
            model_usage = obj.get("modelUsage") or obj.get("model_usage")
            if isinstance(model_usage, dict) and model_usage:
                self.model_usage = model_usage
            dur = obj.get("duration_ms")
            if isinstance(dur, (int, float)) and not isinstance(dur, bool):
                self.duration_ms = float(dur)
            if self.final_text and not self.text_parts:
                self.text_parts.append(self.final_text)
                out.append(
                    StreamPiece(
                        text_delta=self.final_text,
                        final_text=self.final_text,
                        session_id=sid or self.session_id,
                        raw_type=etype,
                        result_usage=self.result_usage,
                        total_cost_usd=self.total_cost_usd,
                        model_usage=self.model_usage,
                    )
                )
            else:
                out.append(
                    StreamPiece(
                        final_text=self.final_text,
                        session_id=sid or self.session_id,
                        raw_type=etype,
                        result_usage=self.result_usage,
                        total_cost_usd=self.total_cost_usd,
                        model_usage=self.model_usage,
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

    def _mark_tool_once(self, tool: dict[str, Any]) -> bool:
        tool_id = str(tool.get("id") or "").strip()
        if tool_id:
            if tool_id in self.emitted_tool_ids:
                return False
            self.emitted_tool_ids.add(tool_id)
            return True
        try:
            fingerprint = json.dumps(
                {
                    "name": tool.get("name") or "tool",
                    "input": tool.get("input") or {},
                },
                ensure_ascii=False,
                sort_keys=True,
                default=str,
            )
        except Exception:
            fingerprint = repr(tool)
        if fingerprint in self.emitted_tool_fingerprints:
            return False
        self.emitted_tool_fingerprints.add(fingerprint)
        return True


def _pick_usage(raw: dict[str, Any]) -> dict[str, Any]:
    """Normalize Claude usage dict to the snake_case numeric fields the client needs.

    Accepts both snake_case (Anthropic wire) and camelCase variants so SDK-shaped
    and CLI-shaped usage both map. Unknown keys are dropped.
    """
    out: dict[str, Any] = {}
    for out_key, candidates in {
        "input_tokens": ("input_tokens", "inputTokens"),
        "output_tokens": ("output_tokens", "outputTokens"),
        "cache_read_input_tokens": ("cache_read_input_tokens", "cacheReadInputTokens"),
        "cache_creation_input_tokens": ("cache_creation_input_tokens", "cacheCreationInputTokens"),
        "cache_read": ("cache_read",),
        "cache_creation": ("cache_creation",),
        "total_tokens": ("total_tokens", "totalTokens"),
    }.items():
        for c in candidates:
            v = raw.get(c)
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                out[out_key] = v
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
