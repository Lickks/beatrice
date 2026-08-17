"""Parse Claude Code CLI stream-json (NDJSON) lines into AWB turn pieces.

Supports shapes from `claude -p --output-format stream-json --verbose
--include-partial-messages` (Claude Code 2.1.x), aligned with local maker-core
claude-code translator coverage:

- text deltas / assistant snapshots
- tool_use / tool_result (incl. delayed input_json)
- thinking start/delta/final/redacted
- parent_tool_use_id / model agentMeta for subagent filtering
- system task_* → agent_task_update pieces
- system compact_boundary → structured compact_boundary piece (not chat text)
- usage / result aggregates
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from typing import Any


@dataclass
class StreamPiece:
    text_delta: str = ""
    tool: dict[str, Any] | None = None
    tool_result: dict[str, Any] | None = None
    thinking: dict[str, Any] | None = None
    agent_task: dict[str, Any] | None = None
    # Local claude-code translator parity: system subtype=compact_boundary.
    compact_boundary: dict[str, Any] | None = None
    agent_meta: dict[str, Any] | None = None
    session_id: str | None = None
    final_text: str | None = None
    error: str | None = None
    raw_type: str | None = None
    # Live per-API-call usage (message_start / message_delta).
    usage: dict[str, Any] | None = None
    # Final result aggregate (from `result`).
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
    result_usage: dict[str, Any] | None = None
    total_cost_usd: float | None = None
    model_usage: dict[str, Any] | None = None
    duration_ms: float | None = None
    # Thinking buffer (mirrors local translator currentThinking).
    current_thinking: dict[str, Any] | None = None
    # Latest agentMeta for main stream / parent-scoped meta for subagents.
    last_agent_meta: dict[str, Any] | None = None
    stream_model_by_parent: dict[str, str] = field(default_factory=dict)
    # task_id → parent tool_use_id (for task_progress frames that omit it).
    task_parent_by_id: dict[str, str] = field(default_factory=dict)
    # Latest compact_boundary payload (local translator parity). Compact-only turns
    # often have no assistant text; callers must not fall back to raw NDJSON.
    last_compact_boundary: dict[str, Any] | None = None

    @property
    def text(self) -> str:
        if self.final_text is not None and self.final_text.strip():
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
            return [
                StreamPiece(
                    text_delta=raw if raw.endswith("\n") else raw + "\n",
                    raw_type="plain",
                )
            ]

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
                # Preserve parent_tool_use_id from wrapper (subagent partials).
                parent = obj.get("parent_tool_use_id") or obj.get("parentToolUseId")
                if parent and "parent_tool_use_id" not in nested:
                    nested["parent_tool_use_id"] = parent
                model = obj.get("model")
                if isinstance(model, str) and model and "model" not in nested:
                    nested["model"] = model
                return self._feed_obj(nested)
            return out

        # system / status / task frames
        if etype == "system":
            return self._feed_system(obj, sid)

        parent_id = _pick_parent_tool_use_id(obj)
        meta = self._resolve_meta(obj, parent_id)

        # Token / partial deltas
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
                    out.append(
                        StreamPiece(
                            text_delta=t,
                            session_id=sid,
                            raw_type=etype or "delta",
                            agent_meta=meta,
                        )
                    )
                    return out
            if dty == "thinking_delta":
                thinking_text = delta.get("thinking")
                if isinstance(thinking_text, str) and thinking_text:
                    out.extend(self._thinking_delta(thinking_text, sid, meta, etype))
                return out
            if dty == "signature_delta":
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
                out.append(
                    StreamPiece(
                        text_delta=t,
                        session_id=sid,
                        raw_type=etype,
                        agent_meta=meta,
                    )
                )
            usage = obj.get("usage")
            if isinstance(usage, dict) and usage:
                out.append(
                    StreamPiece(
                        usage=_pick_usage(usage),
                        session_id=sid,
                        raw_type=etype,
                    )
                )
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
                    if parent_id:
                        tool["parent_tool_use_id"] = parent_id
                    index_key = str(obj.get("index") if obj.get("index") is not None else "")
                    if index_key:
                        self.pending_tools[index_key] = {
                            **tool,
                            "partial_json": "",
                            "agent_meta": meta,
                        }
                    elif self._mark_tool_once(tool):
                        out.append(
                            StreamPiece(
                                tool=tool,
                                session_id=sid,
                                raw_type="tool_use",
                                agent_meta=meta,
                            )
                        )
                elif bty == "thinking":
                    # Thinking block start — open buffer if not already open via deltas.
                    if not self.current_thinking:
                        block_id = f"thinking-{int(time.time() * 1000)}"
                        started = int(time.time() * 1000)
                        self.current_thinking = {
                            "blockId": block_id,
                            "startedAt": started,
                            "text": "",
                        }
                        out.append(
                            StreamPiece(
                                thinking={
                                    "stage": "start",
                                    "blockId": block_id,
                                    "startedAt": started,
                                },
                                session_id=sid,
                                raw_type="thinking_start",
                                agent_meta=meta,
                            )
                        )
                elif bty == "redacted_thinking":
                    block_id = f"redacted-{int(time.time() * 1000)}"
                    out.append(
                        StreamPiece(
                            thinking={"stage": "redacted", "blockId": block_id},
                            session_id=sid,
                            raw_type="thinking_redacted",
                            agent_meta=meta,
                        )
                    )
            return out

        # Full assistant message snapshot
        if etype in ("assistant", "message"):
            msg = obj.get("message") if isinstance(obj.get("message"), dict) else obj
            if isinstance(msg, dict):
                # Prefer message-level meta (uuid / model / parent).
                meta = self._remember_assistant_meta(obj, msg, parent_id) or meta
            texts, tools, thinkings = _content_blocks(
                msg.get("content") if isinstance(msg, dict) else None
            )
            joined = "".join(texts)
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
                        out.append(
                            StreamPiece(
                                text_delta=add,
                                session_id=sid,
                                raw_type=etype,
                                agent_meta=meta,
                            )
                        )
                    self.emitted_assistant_snapshots.add(joined)
                elif not so_far:
                    self.text_parts.append(joined)
                    out.append(
                        StreamPiece(
                            text_delta=joined,
                            session_id=sid,
                            raw_type=etype,
                            agent_meta=meta,
                        )
                    )
                    self.emitted_assistant_snapshots.add(joined)
                else:
                    self.emitted_assistant_snapshots.add(joined)
            for th in thinkings:
                out.extend(self._thinking_final_from_block(th, sid, meta))
            for tool in tools:
                if parent_id and not tool.get("parent_tool_use_id"):
                    tool["parent_tool_use_id"] = parent_id
                if self._mark_tool_once(tool):
                    out.append(
                        StreamPiece(
                            tool=tool,
                            session_id=sid,
                            raw_type="tool_use",
                            agent_meta=meta,
                        )
                    )
            return out

        if etype in ("tool_use", "tool_call"):
            tool = {
                "name": obj.get("name") or obj.get("tool_name") or "tool",
                "id": obj.get("id") or obj.get("tool_use_id"),
                "input": obj.get("input") or obj.get("arguments") or {},
            }
            if parent_id:
                tool["parent_tool_use_id"] = parent_id
            if self._mark_tool_once(tool):
                out.append(
                    StreamPiece(
                        tool=tool,
                        session_id=sid,
                        raw_type=etype,
                        agent_meta=meta,
                    )
                )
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
                    agent_meta=meta,
                )
            )
            return out

        if etype == "content_block_stop":
            index_key = str(obj.get("index") if obj.get("index") is not None else "")
            pending = self.pending_tools.pop(index_key, None)
            if pending:
                pending_meta = pending.pop("agent_meta", None) or meta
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
                            agent_meta=pending_meta if isinstance(pending_meta, dict) else meta,
                        )
                    )
            # Close open thinking buffer on stop if we only saw deltas.
            if self.current_thinking and self.current_thinking.get("text"):
                out.extend(self._close_thinking(sid, meta, etype))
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
                            agent_meta=meta,
                        )
                    )
            return out

        if etype == "message_start":
            usage = obj.get("usage")
            if not isinstance(usage, dict):
                msg = obj.get("message")
                usage = msg.get("usage") if isinstance(msg, dict) else None
            if isinstance(usage, dict) and usage:
                out.append(
                    StreamPiece(usage=_pick_usage(usage), session_id=sid, raw_type=etype)
                )
            model = None
            msg = obj.get("message")
            if isinstance(msg, dict) and isinstance(msg.get("model"), str):
                model = msg["model"]
            if isinstance(model, str) and model:
                key = parent_id or "__main__"
                self.stream_model_by_parent[key] = model
            return out

        if etype == "message_stop":
            if self.current_thinking and self.current_thinking.get("text"):
                out.extend(self._close_thinking(sid, meta, etype))
            return out

        if etype in ("result", "final", "completion"):
            if self.current_thinking and self.current_thinking.get("text"):
                out.extend(self._close_thinking(sid, meta, etype))
            result_text = obj.get("result")
            if not isinstance(result_text, str):
                result_text = obj.get("text") if isinstance(obj.get("text"), str) else None
            if isinstance(result_text, str):
                self.final_text = result_text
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
                    out.append(
                        StreamPiece(
                            text_delta=val,
                            session_id=sid,
                            raw_type=etype or "unknown",
                            agent_meta=meta,
                        )
                    )
                    break
            return out
        return out

    # ── thinking helpers ─────────────────────────────────────────────────────

    def _thinking_delta(
        self,
        text: str,
        sid: str | None,
        meta: dict[str, Any] | None,
        etype: str,
    ) -> list[StreamPiece]:
        out: list[StreamPiece] = []
        if not self.current_thinking:
            block_id = f"thinking-{int(time.time() * 1000)}"
            started = int(time.time() * 1000)
            self.current_thinking = {
                "blockId": block_id,
                "startedAt": started,
                "text": "",
            }
            out.append(
                StreamPiece(
                    thinking={
                        "stage": "start",
                        "blockId": block_id,
                        "startedAt": started,
                    },
                    session_id=sid,
                    raw_type="thinking_start",
                    agent_meta=meta,
                )
            )
        self.current_thinking["text"] = str(self.current_thinking.get("text") or "") + text
        out.append(
            StreamPiece(
                thinking={
                    "stage": "delta",
                    "blockId": self.current_thinking["blockId"],
                    "text": text,
                },
                session_id=sid,
                raw_type=etype or "thinking_delta",
                agent_meta=meta,
            )
        )
        return out

    def _thinking_final_from_block(
        self,
        block: dict[str, Any],
        sid: str | None,
        meta: dict[str, Any] | None,
    ) -> list[StreamPiece]:
        text = block.get("thinking") if isinstance(block.get("thinking"), str) else ""
        if not text and isinstance(block.get("text"), str):
            text = block["text"]
        if block.get("type") == "redacted_thinking":
            block_id = f"redacted-{int(time.time() * 1000)}"
            self.current_thinking = None
            return [
                StreamPiece(
                    thinking={"stage": "redacted", "blockId": block_id},
                    session_id=sid,
                    raw_type="thinking_redacted",
                    agent_meta=meta,
                )
            ]
        if not text:
            return []
        cur = self.current_thinking
        block_id = (
            str(cur.get("blockId"))
            if cur
            else f"thinking-{int(time.time() * 1000)}"
        )
        started = int(cur.get("startedAt") or time.time() * 1000) if cur else int(time.time() * 1000)
        duration_ms = max(0, int(time.time() * 1000) - started)
        # If we never streamed start/delta, emit start so UI has a card.
        out: list[StreamPiece] = []
        if not cur:
            out.append(
                StreamPiece(
                    thinking={
                        "stage": "start",
                        "blockId": block_id,
                        "startedAt": started,
                    },
                    session_id=sid,
                    raw_type="thinking_start",
                    agent_meta=meta,
                )
            )
        self.current_thinking = None
        out.append(
            StreamPiece(
                thinking={
                    "stage": "final",
                    "blockId": block_id,
                    "text": text,
                    "durationMs": duration_ms,
                },
                session_id=sid,
                raw_type="thinking_final",
                agent_meta=meta,
            )
        )
        return out

    def _close_thinking(
        self,
        sid: str | None,
        meta: dict[str, Any] | None,
        etype: str,
    ) -> list[StreamPiece]:
        cur = self.current_thinking
        if not cur:
            return []
        text = str(cur.get("text") or "")
        block_id = str(cur.get("blockId") or f"thinking-{int(time.time() * 1000)}")
        started = int(cur.get("startedAt") or time.time() * 1000)
        duration_ms = max(0, int(time.time() * 1000) - started)
        self.current_thinking = None
        if not text:
            return []
        return [
            StreamPiece(
                thinking={
                    "stage": "final",
                    "blockId": block_id,
                    "text": text,
                    "durationMs": duration_ms,
                },
                session_id=sid,
                raw_type=etype,
                agent_meta=meta,
            )
        ]

    # ── agent meta / system tasks ────────────────────────────────────────────

    def _resolve_meta(
        self,
        obj: dict[str, Any],
        parent_id: str | None,
    ) -> dict[str, Any] | None:
        model = None
        for key in ("model",):
            v = obj.get(key)
            if isinstance(v, str) and v.strip():
                model = v.strip()
                break
        msg = obj.get("message")
        if isinstance(msg, dict) and isinstance(msg.get("model"), str):
            model = msg["model"]
        stream_key = parent_id or "__main__"
        if model:
            self.stream_model_by_parent[stream_key] = model
        stream_model = self.stream_model_by_parent.get(stream_key)
        if parent_id:
            meta: dict[str, Any] = {"parentUuid": parent_id}
            if stream_model:
                meta["model"] = stream_model
            return meta
        if self.last_agent_meta:
            meta = dict(self.last_agent_meta)
            if stream_model:
                meta["model"] = stream_model
            return meta
        if stream_model:
            return {"model": stream_model}
        return None

    def _remember_assistant_meta(
        self,
        obj: dict[str, Any],
        msg: dict[str, Any],
        parent_id: str | None,
    ) -> dict[str, Any] | None:
        meta: dict[str, Any] = {}
        uuid = obj.get("uuid") or msg.get("id") or msg.get("uuid")
        if isinstance(uuid, str) and uuid.strip():
            meta["uuid"] = uuid.strip()
        model = msg.get("model") or obj.get("model")
        if isinstance(model, str) and model.strip():
            meta["model"] = model.strip()
        sid = _pick_session_id(obj) or self.session_id
        if sid:
            meta["sdkSessionId"] = sid
        if parent_id:
            meta["parentUuid"] = parent_id
        if not parent_id and meta:
            self.last_agent_meta = dict(meta)
        if parent_id:
            out = {"parentUuid": parent_id}
            if "model" in meta:
                out["model"] = meta["model"]
            return out
        return meta or self.last_agent_meta

    def _feed_system(self, obj: dict[str, Any], sid: str | None) -> list[StreamPiece]:
        """Map system/task frames → agent_task pieces (local translator parity)."""
        subtype = str(obj.get("subtype") or "")
        if subtype == "compact_boundary":
            # Mirror maker-core claude-code translator handleSystem(compact_boundary):
            # only the structured boundary is user-visible; never dump the raw frame.
            meta = obj.get("compact_metadata")
            if not isinstance(meta, dict):
                meta = obj.get("compactMetadata") if isinstance(obj.get("compactMetadata"), dict) else {}
            boundary_id = obj.get("uuid") or obj.get("id") or meta.get("boundary_id")
            trigger = meta.get("trigger") if isinstance(meta.get("trigger"), str) else "auto"
            pre_tokens = meta.get("pre_tokens")
            if not isinstance(pre_tokens, (int, float)):
                pre_tokens = meta.get("preTokens")
            post_tokens = meta.get("post_tokens")
            if not isinstance(post_tokens, (int, float)):
                post_tokens = meta.get("postTokens")
            duration_ms = meta.get("duration_ms")
            if not isinstance(duration_ms, (int, float)):
                duration_ms = meta.get("durationMs")
            boundary: dict[str, Any] = {
                "trigger": trigger or "auto",
                "pre_tokens": int(pre_tokens) if isinstance(pre_tokens, (int, float)) else 0,
                "post_tokens": int(post_tokens) if isinstance(post_tokens, (int, float)) else 0,
                "duration_ms": int(duration_ms) if isinstance(duration_ms, (int, float)) else 0,
            }
            if isinstance(boundary_id, str) and boundary_id.strip():
                boundary["boundary_id"] = boundary_id.strip()
            preserved = meta.get("preserved_segment") or meta.get("preservedSegment")
            if isinstance(preserved, dict) and preserved:
                boundary["preserved_segment"] = preserved
            self.last_compact_boundary = dict(boundary)
            return [
                StreamPiece(
                    compact_boundary=boundary,
                    session_id=sid or self.session_id,
                    raw_type="compact_boundary",
                )
            ]
        if subtype in (
            "task_started",
            "task_progress",
            "task_notification",
            "task_updated",
        ):
            update = _to_agent_task_update(obj, self.task_parent_by_id)
            if update:
                return [
                    StreamPiece(
                        agent_task=update,
                        session_id=sid or self.session_id,
                        raw_type=subtype,
                    )
                ]
            return []
        # status thinking/compacting/init/compact_result → control frames only.
        # Local translator also drops these from chat text.
        return []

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


_WORKFLOW_PROGRESS_MAX_ENTRIES = 2000
_WORKFLOW_PROGRESS_PREVIEW_MAX = 300
_WORKFLOW_PROGRESS_SUMMARY_MAX = 160
_WORKFLOW_PROGRESS_TEXT_MAX = 200
_WORKFLOW_PROGRESS_STRING_FIELDS = (
    ("title", _WORKFLOW_PROGRESS_TEXT_MAX),
    ("label", _WORKFLOW_PROGRESS_TEXT_MAX),
    ("phaseTitle", _WORKFLOW_PROGRESS_TEXT_MAX),
    ("agentId", _WORKFLOW_PROGRESS_TEXT_MAX),
    ("model", _WORKFLOW_PROGRESS_TEXT_MAX),
    ("state", _WORKFLOW_PROGRESS_TEXT_MAX),
    ("lastToolName", _WORKFLOW_PROGRESS_TEXT_MAX),
    ("agentType", _WORKFLOW_PROGRESS_TEXT_MAX),
    ("lastToolSummary", _WORKFLOW_PROGRESS_SUMMARY_MAX),
    ("resultPreview", _WORKFLOW_PROGRESS_PREVIEW_MAX),
    ("promptPreview", _WORKFLOW_PROGRESS_PREVIEW_MAX),
    ("error", _WORKFLOW_PROGRESS_PREVIEW_MAX),
)
_WORKFLOW_PROGRESS_NUMBER_FIELDS = (
    "phaseIndex",
    "queuedAt",
    "startedAt",
    "lastProgressAt",
    "attempt",
)


def _normalize_workflow_progress(raw: Any) -> list[dict[str, Any]] | None:
    """Defensive narrow of CLI ``workflow_progress`` (same contract as desktop)."""
    if not isinstance(raw, list):
        return None
    out: list[dict[str, Any]] = []
    for item in raw:
        if len(out) >= _WORKFLOW_PROGRESS_MAX_ENTRIES:
            break
        if not isinstance(item, dict):
            continue
        kind = item.get("type")
        if kind not in ("workflow_phase", "workflow_agent"):
            continue
        index = item.get("index")
        if not isinstance(index, (int, float)) or isinstance(index, bool):
            continue
        entry: dict[str, Any] = {"type": kind, "index": index}
        for key, max_len in _WORKFLOW_PROGRESS_STRING_FIELDS:
            value = item.get(key)
            if isinstance(value, str) and value:
                entry[key] = value if len(value) <= max_len else f"{value[: max_len - 1]}…"
        for key in _WORKFLOW_PROGRESS_NUMBER_FIELDS:
            value = item.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                entry[key] = value
        if isinstance(item.get("cached"), bool):
            entry["cached"] = item["cached"]
        out.append(entry)
    return out or None


def _to_agent_task_update(
    obj: dict[str, Any],
    task_parent_by_id: dict[str, str],
) -> dict[str, Any] | None:
    subtype = str(obj.get("subtype") or "")
    task_id = obj.get("task_id") or obj.get("taskId")
    if not isinstance(task_id, str) or not task_id:
        # task_updated may only have patch
        if subtype == "task_updated":
            task_id = obj.get("task_id") or obj.get("taskId")
        if not isinstance(task_id, str) or not task_id:
            return None

    parent = obj.get("tool_use_id") or obj.get("toolUseId") or obj.get("parent_tool_use_id")
    if isinstance(parent, str) and parent:
        task_parent_by_id[task_id] = parent
    else:
        parent = task_parent_by_id.get(task_id)

    if subtype == "task_updated":
        patch = obj.get("patch") if isinstance(obj.get("patch"), dict) else {}
        raw_status = patch.get("status") if isinstance(patch, dict) else None
        error = patch.get("error") if isinstance(patch, dict) else None
        description = patch.get("description") if isinstance(patch, dict) else None
        has_status = isinstance(raw_status, str) and raw_status
        has_error = isinstance(error, str) and error
        if not has_status and not has_error:
            return None
        status = "running"
        if raw_status in ("failed", "stopped", "completed"):
            status = raw_status
        elif has_error:
            status = "failed"
        update: dict[str, Any] = {
            "provider": "claude-code",
            "taskId": task_id,
            "status": status,
        }
        if parent:
            update["parentToolUseId"] = parent
        if isinstance(description, str) and description:
            update["description"] = description
        if has_error:
            update["summary"] = error
        return update

    status = "running"
    if subtype == "task_notification":
        st = obj.get("status")
        status = st if st in ("failed", "stopped", "completed") else "completed"

    update = {
        "provider": "claude-code",
        "taskId": task_id,
        "status": status,
    }
    if parent:
        update["parentToolUseId"] = parent
    if isinstance(obj.get("description"), str) and obj["description"]:
        update["title"] = obj["description"]
    if isinstance(obj.get("prompt"), str) and obj["prompt"]:
        update["description"] = obj["prompt"]
    if isinstance(obj.get("summary"), str) and obj["summary"]:
        update["summary"] = obj["summary"]
    if isinstance(obj.get("output_file"), str) and obj["output_file"]:
        update["outputFile"] = obj["output_file"]
    if isinstance(obj.get("task_type"), str) and obj["task_type"]:
        update["taskType"] = obj["task_type"]
    if isinstance(obj.get("workflow_name"), str) and obj["workflow_name"]:
        update["workflowName"] = obj["workflow_name"]
    if isinstance(obj.get("last_tool_name"), str) and obj["last_tool_name"]:
        update["lastToolName"] = obj["last_tool_name"]
    workflow_progress = _normalize_workflow_progress(obj.get("workflow_progress"))
    if workflow_progress:
        update["workflowProgress"] = workflow_progress
    usage = obj.get("usage")
    if isinstance(usage, dict):
        u: dict[str, Any] = {}
        if isinstance(usage.get("total_tokens"), (int, float)):
            u["totalTokens"] = usage["total_tokens"]
        if isinstance(usage.get("tool_uses"), (int, float)):
            u["toolUses"] = usage["tool_uses"]
        if isinstance(usage.get("duration_ms"), (int, float)):
            u["durationMs"] = usage["duration_ms"]
        if u:
            update["usage"] = u
    return update


def _pick_usage(raw: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for out_key, candidates in {
        "input_tokens": ("input_tokens", "inputTokens"),
        "output_tokens": ("output_tokens", "outputTokens"),
        "cache_read_input_tokens": ("cache_read_input_tokens", "cacheReadInputTokens"),
        "cache_creation_input_tokens": (
            "cache_creation_input_tokens",
            "cacheCreationInputTokens",
        ),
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


def _pick_parent_tool_use_id(obj: dict[str, Any]) -> str | None:
    for key in ("parent_tool_use_id", "parentToolUseId", "parent_uuid", "parentUuid"):
        v = obj.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()
    msg = obj.get("message")
    if isinstance(msg, dict):
        for key in ("parent_tool_use_id", "parentToolUseId"):
            v = msg.get(key)
            if isinstance(v, str) and v.strip():
                return v.strip()
    return None


def _content_blocks(
    content: Any,
) -> tuple[list[str], list[dict[str, Any]], list[dict[str, Any]]]:
    texts: list[str] = []
    tools: list[dict[str, Any]] = []
    thinkings: list[dict[str, Any]] = []
    if isinstance(content, str):
        if content:
            texts.append(content)
        return texts, tools, thinkings
    if not isinstance(content, list):
        return texts, tools, thinkings
    for block in content:
        if not isinstance(block, dict):
            if isinstance(block, str) and block:
                texts.append(block)
            continue
        bty = str(block.get("type") or "")
        if bty in ("thinking", "redacted_thinking"):
            thinkings.append(block)
            continue
        if bty in ("text", "output_text", "input_text") or ("text" in block and bty != "thinking"):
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
    return texts, tools, thinkings
