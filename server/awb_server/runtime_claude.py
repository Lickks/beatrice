from __future__ import annotations

import os
import re
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Any, Callable

from .config import Settings
from .events import Event, EventBus
from .isolation import build_child_env, operator_identity, spawn_as_operator
from .process_registry import ProcessRegistry
from .store import Operator, Store
from .stream_parse import StreamAccumulator

Emit = Callable[[Event], None]


def _looks_like_stream_json_dump(text: str) -> bool:
    """True when text is Claude stream-json NDJSON, not user-facing assistant prose.

    Compact-only turns often leave ``acc.text`` empty; raw stream-json dumps must
    not be painted as assistant bubbles. Local claude-code only surfaces
    ``compact_boundary`` for control frames.
    """
    s = (text or "").strip()
    if not s or not s.startswith("{"):
        return False
    # Multi-object dump (one JSON object per line, common stream-json shape).
    if "\n{" in s or s.count('{"type"') >= 2 or s.count('"type":') >= 2:
        return True
    # Single control/result frame.
    markers = (
        '"type":"system"',
        '"type": "system"',
        '"type":"result"',
        '"type": "result"',
        '"subtype":"compact_boundary"',
        '"subtype": "compact_boundary"',
        '"subtype":"compact_result"',
        '"subtype": "compact_result"',
        '"compact_metadata"',
        '"compactMetadata"',
    )
    return any(m in s for m in markers)


def is_real_claude_resume_id(resume: Any) -> bool:
    """True only for a real Claude CLI session id (never invent / never store fakes).

    Historical AWB code wrote synthetic ``resume_<hex>`` placeholders when the CLI
    did not report a session_id. Those values are not valid ``--resume`` targets
    and must never be persisted or applied.

    Also reject desktop bookkeeping markers:
    - ``awb:<sess_...>`` (desktop→Server binding, not Claude)
    - ``<pending>`` (SDK not yet filled)
    - ``usage:...`` titles mistakenly reused as ids
    """
    if not isinstance(resume, str):
        return False
    s = resume.strip()
    if not s:
        return False
    if s.startswith("resume_"):
        return False
    if s.startswith("awb:"):
        return False
    if s.startswith("usage:"):
        return False
    if s in ("<pending>", "pending", "new"):
        return False
    return True


def normalize_claude_resume_id(resume: Any) -> str | None:
    if not is_real_claude_resume_id(resume):
        return None
    return str(resume).strip()


class TurnRuntime:
    """
    Engine runtime for a single turn (non-product path).

    Product chat is original-path cc-mgr (desktop remoteCcQueryFactory), not
    TurnRuntime. This class remains for demo / direct-claude helpers such as
    ``session_compact`` and admin tooling.

    Modes (AWB_ENGINE / engine_mode):
    - demo: deterministic file ops (no claude) — **default**
    - claude: direct `claude` CLI subprocess — compact / lab fallback
    - auto: prefer claude if available, else demo

    Streaming:
    - CLI path uses `--output-format stream-json` and emits SSE `text` deltas.
    """

    def __init__(
        self,
        store: Store,
        bus: EventBus,
        *,
        engine_mode: str | None = None,
        process_registry: ProcessRegistry | None = None,
        settings: Settings | None = None,
    ) -> None:
        self.store = store
        self.bus = bus
        self.procs = process_registry or ProcessRegistry()
        self.settings = settings
        env_mode = (engine_mode or os.environ.get("AWB_ENGINE") or "auto").lower()
        self.engine_mode = env_mode
        self._interrupt: dict[str, threading.Event] = {}
        self._approval_wait: dict[str, threading.Event] = {}
        self._approval_result: dict[str, str] = {}
        # turn_id → last compact_boundary payload (not stored on the turn row).
        self._turn_compact_boundary: dict[str, dict[str, Any]] = {}
        self._lock = threading.Lock()

    def _claude_bin(self) -> str:
        """Configured binary name or path (env / default)."""
        return (
            os.environ.get("AWB_CLAUDE_BIN")
            or os.environ.get("CLAUDE_BIN")
            or "claude"
        )

    def _sdk_model_string(self, model: str) -> str:
        """Append Claude Code's `[1m]` window hint for 1M-context models.

        Claude Code treats unknown models as 200K; the suffix tells it the real
        window so compaction math and modelUsage.contextWindow line up with the
        model catalog (admin override > KNOWN_CONTEXT_WINDOWS). Gateway routes
        the suffixed id.
        """
        from .models import resolved_context_window

        window = resolved_context_window(model)
        if window and window >= 1_000_000:
            return f"{model}[1m]"
        return model

    def _resolve_claude_bin(self) -> str | None:
        """Resolve claude executable to an absolute path CreateProcess can spawn.

        On Windows, ``subprocess.Popen(['claude', ...])`` does **not** apply
        ``PATHEXT`` the way the shell does. ``shutil.which('claude')`` may return
        ``...\\claude.CMD`` while bare ``claude`` still raises FileNotFoundError.
        Always prefer the absolute path from which (or an explicit absolute env).
        """
        configured = (self._claude_bin() or "claude").strip() or "claude"
        # Explicit path (absolute or containing a separator): use if it exists.
        if os.path.isabs(configured) or os.path.sep in configured or (
            os.path.altsep and os.path.altsep in configured
        ):
            if os.path.isfile(configured):
                return configured
        found = shutil.which(configured)
        if found:
            return found
        # Windows: bare name may only resolve via .cmd/.bat; try common suffixes.
        if os.name == "nt" and not os.path.splitext(configured)[1]:
            for ext in (".cmd", ".CMD", ".bat", ".BAT", ".exe", ".EXE"):
                found = shutil.which(configured + ext)
                if found:
                    return found
        return None

    def _output_format(self) -> str:
        # stream-json = true streaming; text kept as escape hatch
        return (os.environ.get("AWB_CLAUDE_OUTPUT_FORMAT") or "stream-json").strip() or "stream-json"

    def _include_partial(self) -> bool:
        # partial deltas when supported by CLI; default on for stream-json
        raw = os.environ.get("AWB_CLAUDE_INCLUDE_PARTIAL")
        if raw is None:
            return self._output_format() == "stream-json"
        return raw.strip() not in ("0", "false", "no", "off")

    def _resolve_mode(self) -> str:
        if self.engine_mode in ("demo", "claude"):
            return self.engine_mode
        claude = self._resolve_claude_bin()
        if claude:
            return "claude"
        return "demo"

    def start_turn(
        self,
        operator: Operator,
        session: dict[str, Any],
        turn: dict[str, Any],
    ) -> None:
        """Fire-and-forget worker thread."""
        stop = threading.Event()
        with self._lock:
            self._interrupt[turn["id"]] = stop

        t = threading.Thread(
            target=self._run_turn,
            args=(operator, session, turn, stop),
            name=f"turn-{turn['id']}",
            daemon=True,
        )
        t.start()

    def compact_session(
        self,
        operator: Operator,
        session: dict[str, Any],
        *,
        instructions: str | None = None,
        model: str | None = None,
        permission_mode: str | None = None,
    ) -> dict[str, Any]:
        """LEGACY TurnRuntime compact. Product ring compact is desktop claude-input.

        Requires a real Claude ``resume_id``. Runs ``claude -p /compact`` with
        ``--resume`` so the CLI summarizes the same TurnRuntime transcript —
        not a fresh empty session, and not the product cc-mgr query.
        """
        sid = session["id"]
        resume = normalize_claude_resume_id(session.get("resume_id"))
        if not resume:
            return {
                "ok": False,
                "noop": True,
                "code": "no_resume",
                "error": "No Claude resume_id on this AWB session; cannot compact",
                "resume_id": None,
                "session_id": sid,
            }
        if session.get("status") == "running":
            return {
                "ok": False,
                "noop": False,
                "code": "turn_busy",
                "error": "session already has a running turn",
                "resume_id": resume,
                "session_id": sid,
            }

        prompt = "/compact"
        extra = (instructions or "").strip()
        if extra:
            prompt = f"/compact {extra}"

        turn = self.store.create_turn(operator, sid, prompt)
        tid = turn["id"]
        if model:
            turn["model"] = model
        if permission_mode:
            turn["permission_mode"] = permission_mode
        turn["control"] = "compact"

        # Refresh session row (workspace_path) after create_turn may touch status.
        sess = self.store.get_session(operator, sid) or session
        sess = dict(sess)
        sess["resume_id"] = resume

        stop = threading.Event()
        with self._lock:
            self._interrupt[tid] = stop
        try:
            self._run_turn(operator, sess, turn, stop)
        finally:
            with self._lock:
                self._interrupt.pop(tid, None)

        finished = self.store.get_turn(operator, tid) or {}
        refreshed = self.store.get_session(operator, sid) or sess
        new_resume = normalize_claude_resume_id(refreshed.get("resume_id")) or resume
        status = str(finished.get("status") or "")
        raw_output = str(finished.get("output_text") or "")
        err = finished.get("error")
        with self._lock:
            compact_boundary = self._turn_compact_boundary.pop(tid, None)
        # Detect "no messages" on the raw payload before scrubbing NDJSON dumps.
        lower_raw = raw_output.lower()
        if "no messages to compact" in lower_raw:
            return {
                "ok": True,
                "noop": True,
                "code": "no_messages",
                "error": None,
                "output": "",
                "resume_id": new_resume,
                "session_id": sid,
                "turn_id": tid,
                "compact_boundary": compact_boundary,
            }
        if status == "error" or err:
            return {
                "ok": False,
                "noop": False,
                "code": "compact_failed",
                "error": str(err or "compact failed"),
                "output": "",
                "resume_id": new_resume,
                "session_id": sid,
                "turn_id": tid,
                "compact_boundary": compact_boundary,
            }
        return {
            "ok": True,
            "noop": False,
            "code": "compacted",
            "error": None,
            # Local silent compact: only compact_boundary is user-visible. Never
            # return stream-json / control-frame dumps as assistant text.
            "output": "",
            "resume_id": new_resume,
            "session_id": sid,
            "turn_id": tid,
            "compact_boundary": compact_boundary,
        }

    def interrupt(self, turn_id: str) -> bool:
        with self._lock:
            ev = self._interrupt.get(turn_id)
        if not ev:
            return self.procs.kill_turn(turn_id)
        ev.set()
        self.procs.kill_turn(turn_id)
        return True

    def resolve_approval(self, approval_id: str, decision: str) -> None:
        with self._lock:
            self._approval_result[approval_id] = decision
            ev = self._approval_wait.get(approval_id)
        if ev:
            ev.set()

    def wait_approval(self, approval_id: str, timeout: float = 120.0) -> str:
        ev = threading.Event()
        with self._lock:
            self._approval_wait[approval_id] = ev
        ok = ev.wait(timeout=timeout)
        with self._lock:
            decision = self._approval_result.pop(approval_id, "deny")
            self._approval_wait.pop(approval_id, None)
        if not ok:
            return "timeout"
        return decision

    def _emit(
        self,
        session_id: str,
        turn_id: str,
        etype: str,
        data: dict[str, Any] | None = None,
    ) -> None:
        self.bus.publish(
            Event(type=etype, session_id=session_id, turn_id=turn_id, data=data or {})
        )

    def _run_turn(
        self,
        operator: Operator,
        session: dict[str, Any],
        turn: dict[str, Any],
        stop: threading.Event,
    ) -> None:
        sid = session["id"]
        tid = turn["id"]
        cwd = Path(session["workspace_path"])
        mode = self._resolve_mode()
        self._emit(sid, tid, "turn_started", {"mode": mode, "input": turn["input_text"]})
        try:
            if stop.is_set():
                raise InterruptedError("interrupted")
            if mode == "claude":
                output, resume, usage = self._run_claude(operator, cwd, session, turn, stop)
            else:
                output = self._run_demo(operator, session, turn, stop)
                # Demo never invents a Claude resume id; keep a real one if present.
                resume = normalize_claude_resume_id(session.get("resume_id"))
                usage = None
            if stop.is_set():
                raise InterruptedError("interrupted")
            # Only persist real Claude CLI session ids. Never invent resume_* fakes —
            # those break multi-turn continuity and make /compact see an empty session.
            resume = normalize_claude_resume_id(resume) or normalize_claude_resume_id(
                session.get("resume_id")
            )
            if resume:
                self.store.update_session(
                    sid, resume_id=resume, status="idle", operator_id=operator.id
                )
            else:
                self.store.update_session(sid, status="idle", operator_id=operator.id)
            # Last line of defense: never persist stream-json NDJSON as assistant text.
            if _looks_like_stream_json_dump(output):
                output = ""
            if str(turn.get("control") or "") == "compact" and not (output or "").strip():
                output = ""
            self.store.finish_turn(
                tid,
                status="done",
                output_text=output,
                session_id=sid,
                usage=usage if isinstance(usage, dict) else None,
                operator_id=operator.id,
            )
            done_data: dict[str, Any] = {"output": output, "resume_id": resume}
            if usage:
                # Flatten the usage summary into the done payload so the client
                # reads result.usage / total_cost_usd / model_usage at the top
                # level (mirrors the local claude-code `done` event shape).
                done_data.update(usage)
            self._emit(sid, tid, "done", done_data)
        except InterruptedError:
            self.store.finish_turn(
                tid,
                status="interrupted",
                output_text="",
                session_id=sid,
                operator_id=operator.id,
            )
            self._emit(sid, tid, "error", {"error": "interrupted", "code": "interrupted"})
        except Exception as e:
            self.store.finish_turn(
                tid,
                status="error",
                output_text="",
                error=str(e),
                session_id=sid,
                operator_id=operator.id,
            )
            self._emit(sid, tid, "error", {"error": str(e)})
        finally:
            with self._lock:
                self._interrupt.pop(tid, None)

    def _run_demo(
        self,
        operator: Operator,
        session: dict[str, Any],
        turn: dict[str, Any],
        stop: threading.Event,
    ) -> str:
        text = turn["input_text"]
        sid = session["id"]
        tid = turn["id"]
        cwd = Path(session["workspace_path"])
        cwd.mkdir(parents=True, exist_ok=True)

        m_appr = re.search(
            r"APPROVE\s+tool=(\S+)(?:\s+detail=(.+))?$",
            text,
            re.MULTILINE,
        )
        if m_appr:
            tool = m_appr.group(1)
            detail = (m_appr.group(2) or "").strip()
            ap = self.store.create_approval(tid, sid, tool, detail)
            self._emit(
                sid,
                tid,
                "approval",
                {
                    "approval_id": ap["id"],
                    "tool_name": tool,
                    "detail": detail,
                    "status": "pending",
                },
            )
            decision = self.wait_approval(ap["id"], timeout=60.0)
            if decision != "approve":
                msg = f"tool {tool} denied (decision={decision})"
                self._emit(sid, tid, "text", {"text": msg, "delta": True})
                return msg
            self._emit(sid, tid, "text", {"text": f"tool {tool} approved; continuing", "delta": True})

        m_write = re.search(
            r"WRITE\s+(\S+)\s*<<<\s*\n(.*?)\n>>>",
            text,
            re.DOTALL,
        )
        if m_write:
            rel = m_write.group(1).strip()
            content = m_write.group(2)
            if ".." in rel or rel.startswith("/") or rel.startswith("\\"):
                raise ValueError("demo write path invalid")
            target = (cwd / rel).resolve()
            target.relative_to(cwd.resolve())
            target.parent.mkdir(parents=True, exist_ok=True)
            self._emit(
                sid,
                tid,
                "tool",
                {"name": "Write", "path": rel, "bytes": len(content.encode("utf-8"))},
            )
            target.write_text(content, encoding="utf-8")
            out = f"Wrote {rel} ({len(content)} chars) [demo engine]"
            self._emit(sid, tid, "text", {"text": out, "delta": True})
            return out

        note = cwd / "awb_turn_notes.md"
        line = f"- turn {tid}: {text[:200]}\n"
        self._emit(sid, tid, "tool", {"name": "Write", "path": "awb_turn_notes.md"})
        with note.open("a", encoding="utf-8") as f:
            f.write(line)
        out = f"[demo] recorded note; input_len={len(text)}; resume={session.get('resume_id') or 'new'}"
        self._emit(sid, tid, "text", {"text": out, "delta": True})
        return out

    def _build_claude_cmd(self, session: dict[str, Any], turn: dict[str, Any]) -> list[str]:
        # Prefer absolute path so Windows CreateProcess can spawn .cmd wrappers.
        bin_name = self._resolve_claude_bin() or self._claude_bin()
        # Plan mode (Cindy one-shot) maps to Claude Code permission-mode=plan.
        if turn.get("plan_mode"):
            permission_mode = "plan"
        else:
            from . import platform_settings as ps

            permission_mode = (
                str(turn.get("permission_mode") or "").strip()
                or ps.permission_mode()
            )
        from . import platform_settings as ps

        model = (
            str(turn.get("model") or "").strip()
            or ps.gateway_default_model()
            or os.environ.get("AWB_CLAUDE_MODEL")
        )
        # Claude Code window hint: for models with a 1M+ context (see
        # models.KNOWN_CONTEXT_WINDOWS), append the `[1m]` suffix so the CLI's
        # compaction accounting and modelUsage.contextWindow use the real 1M
        # window instead of the 200K unknown-model default. Mirrors the desktop
        # local path's toSdkModelString. The gateway routes the suffixed id.
        sdk_model = self._sdk_model_string(model) if model else model
        out_fmt = self._output_format()
        cmd = [
            bin_name,
            "-p",
            turn["input_text"],
            "--output-format",
            out_fmt,
            "--permission-mode",
            permission_mode,
        ]
        # Print-mode stream-json often only emits a final result unless verbose.
        # Partial messages (when supported) give true token deltas.
        if out_fmt == "stream-json":
            verbose = (os.environ.get("AWB_CLAUDE_VERBOSE") or "1").strip().lower()
            if verbose not in ("0", "false", "no", "off"):
                cmd.append("--verbose")
            if self._include_partial():
                cmd.append("--include-partial-messages")
        if sdk_model:
            cmd.extend(["--model", sdk_model])
        resume = normalize_claude_resume_id(session.get("resume_id"))
        if resume:
            cmd.extend(["--resume", resume])
        return cmd

    def _handle_stream_pieces(
        self,
        sid: str,
        tid: str,
        acc: StreamAccumulator,
        line: str,
    ) -> None:
        for piece in acc.feed_line(line):
            if piece.text_delta:
                payload: dict[str, Any] = {"text": piece.text_delta, "delta": True}
                if piece.agent_meta:
                    payload["agent_meta"] = piece.agent_meta
                self._emit(sid, tid, "text", payload)
            if piece.tool:
                payload = {
                    "name": piece.tool.get("name") or "tool",
                    "id": piece.tool.get("id"),
                    "input": piece.tool.get("input") or {},
                }
                if piece.tool.get("parent_tool_use_id"):
                    payload["parent_tool_use_id"] = piece.tool.get("parent_tool_use_id")
                if piece.agent_meta:
                    payload["agent_meta"] = piece.agent_meta
                self._emit(
                    sid,
                    tid,
                    "tool_update" if piece.tool.get("update") else "tool",
                    payload,
                )
            if piece.tool_result:
                payload = {
                    "tool_use_id": piece.tool_result.get("tool_use_id") or "",
                    "content": piece.tool_result.get("content") or "",
                    "is_error": bool(piece.tool_result.get("is_error")),
                }
                if piece.agent_meta:
                    payload["agent_meta"] = piece.agent_meta
                self._emit(sid, tid, "tool_result", payload)
            if piece.thinking:
                # stages: start / delta / final / redacted — desktop maker:event thinking
                payload = dict(piece.thinking)
                if piece.agent_meta:
                    payload["agent_meta"] = piece.agent_meta
                self._emit(sid, tid, "thinking", payload)
            if piece.agent_task:
                self._emit(sid, tid, "agent_task_update", dict(piece.agent_task))
            if piece.compact_boundary:
                boundary = dict(piece.compact_boundary)
                with self._lock:
                    self._turn_compact_boundary[tid] = boundary
                # Same shape as maker-core compact_boundary (local silent compact).
                self._emit(sid, tid, "compact_boundary", boundary)
            if piece.error:
                # non-terminal until process exits; surface as text for visibility
                self._emit(sid, tid, "text", {"text": f"[claude error] {piece.error}", "delta": True})
            if piece.usage:
                # Live per-API-call usage: desktop updates tokenUsage / contextTokens
                # while the turn is still streaming (mirrors local message_delta path).
                self._emit(sid, tid, "usage", {"usage": piece.usage})

    def _usage_summary(self, acc: StreamAccumulator) -> dict[str, Any] | None:
        """Collapse the final `result` usage into the done event payload.

        `usage` = per-turn aggregate (each TurnRuntime turn is a fresh `claude -p`
        subprocess, so result.usage is NOT session-cumulative); `total_cost_usd`
        = subprocess-cumulative cost; `model_usage` = per-model tokens/cost +
        contextWindow. Client mirrors the local claude-code chain semantics.
        """
        summary: dict[str, Any] = {}
        if acc.result_usage:
            summary["usage"] = acc.result_usage
        if acc.total_cost_usd is not None:
            summary["total_cost_usd"] = acc.total_cost_usd
        if acc.model_usage:
            summary["model_usage"] = acc.model_usage
        if acc.duration_ms is not None:
            summary["duration_ms"] = acc.duration_ms
        return summary if summary else None

    def _run_claude(
        self,
        operator: Operator,
        cwd: Path,
        session: dict[str, Any],
        turn: dict[str, Any],
        stop: threading.Event,
    ) -> tuple[str, str | None, dict[str, Any] | None]:
        """Direct Claude CLI subprocess. Streams stdout lines."""
        sid = session["id"]
        tid = turn["id"]
        cmd = self._build_claude_cmd(session, turn)
        from . import platform_settings as ps

        model = (
            str(turn.get("model") or "").strip()
            or ps.gateway_default_model()
            or os.environ.get("AWB_CLAUDE_MODEL")
        )
        permission_mode = (
            str(turn.get("permission_mode") or "").strip()
            or ps.permission_mode()
        )
        self._emit(
            sid,
            tid,
            "tool",
            {
                "name": "claude_cli",
                "cmd": cmd[:6],
                "model": model,
                "permission_mode": permission_mode,
                "output_format": self._output_format(),
            },
        )
        # Per-operator env: allowlist only. Never inherit AWB_MYSQL_*/ADMIN/control
        # secrets (prompt-proxy exfiltration surface).
        env = build_child_env(
            self.settings or Settings(),
            unix_user=operator.unix_user
            if operator.isolation_mode != "off" and operator.unix_user
            else "awb",
            home_dir=Path(operator.home_dir)
            if operator.isolation_mode != "off" and operator.home_dir
            else Path.cwd(),
        )
        try:
            if self.settings is not None and operator.isolation_mode != "off":
                proc = spawn_as_operator(
                    self.settings,
                    operator,
                    cmd,
                    cwd=cwd,
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    stdin=subprocess.DEVNULL,
                )
            else:
                proc = subprocess.Popen(
                    cmd,
                    cwd=str(cwd),
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    bufsize=1,
                )
        except FileNotFoundError as e:
            resolved = self._resolve_claude_bin()
            hint = resolved or self._claude_bin()
            raise RuntimeError(
                f"{hint} CLI not found "
                f"(configured={self._claude_bin()!r}; "
                f"on Windows set AWB_CLAUDE_BIN to the full path of claude.cmd)"
            ) from e

        self.procs.register(
            tid,
            sid,
            proc,
            operator_id=operator.id,
            unix_user=operator.unix_user,
        )
        acc = StreamAccumulator()
        try:
            assert proc.stdout is not None
            while True:
                if stop.is_set():
                    proc.kill()
                    raise InterruptedError("interrupted")
                line = proc.stdout.readline()
                if not line and proc.poll() is not None:
                    break
                if line:
                    self._handle_stream_pieces(sid, tid, acc, line.rstrip("\n"))
            err = ""
            if proc.stderr:
                err = proc.stderr.read() or ""
            is_compact = str(turn.get("control") or "") == "compact"
            if proc.returncode not in (0, None):
                if acc.text:
                    # partial success with non-zero — still return streamed text
                    return acc.text, acc.session_id, self._usage_summary(acc)
                if is_compact or acc.last_compact_boundary:
                    # Compact-only success can still exit non-zero on some CLI builds
                    # after writing compact_boundary; treat as empty prose.
                    return "", acc.session_id, self._usage_summary(acc)
                raise RuntimeError(f"claude exit {proc.returncode}: {err[:500]}")
            if acc.text:
                output = acc.text
            elif is_compact or acc.last_compact_boundary:
                # Local silent compact: no assistant bubble.
                output = ""
            else:
                output = "(empty claude output)"
            if acc.last_error and not acc.text and not acc.last_compact_boundary:
                raise RuntimeError(acc.last_error)
            return output, acc.session_id, self._usage_summary(acc)
        finally:
            self.procs.unregister(tid)
