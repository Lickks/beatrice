"""第 6 项（节点侧）：无人值守运行驱动。

长轮询控制面 ``/team/node/v1/poll`` 领运行（及插话、停止命令）→ 以数字员工的 operator 身份
准备工位 → 起 / 续会话跑一轮（engines.py）→ 回报执行日志、会话 id、用量、结果。
桌面不在线也照样跑完。额度闸、隔离（spawn_as_operator / 每 operator 的 daemon）、空闲回收沿用现有的。
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

from awb_node.team import gc
from awb_node.team.engines import (
    QUOTA_WINDOW_EXHAUSTED, EngineError, TurnRequest, TurnResult, make_turn, window_exhausted_error,
)

log = logging.getLogger("awb.team.runner")

POLL_WAIT_SEC = 25
MESSAGE_FLUSH_SEC = 0.5
#: 收尾时最后一批消息发不出去的重试间隔（秒）
CLOSE_FLUSH_RETRY_SEC = (0, 1, 3)
#: turn 建好前到的插话最多等多久让这一轮真正开始（Claude query/start 最长 120 秒）
PENDING_STEER_WAIT_SEC = 150
MCP_TEAM_SCRIPT = "/opt/awb/libexec/awb-team-mcp.py"
MCP_SSH_BUNDLE = "/opt/awb/cc-mgr/beatrice-ssh.cjs"
#: 上报给控制面的改动文件条数上限
CHANGED_FILES_LIMIT = 500
MCP_MEMORY_BUNDLE = "/opt/awb/cc-mgr/beatrice-memory.cjs"
#: 自定义环境变量不得覆盖的键（凭证由平台注入，PATH/HOME 由隔离层定）
_ENV_DENY_PREFIX = ("ANTHROPIC_", "CLAUDE_", "CODEX_", "OPENAI_", "AWB_", "XDT_")
_ENV_DENY = {"PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "SHELL"}
_SLUG_RE = re.compile(r"[^a-z0-9-]+")


def _memory_rules() -> str:
    try:
        return (Path(__file__).with_name("memory_prompt.md")).read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def filter_custom_env(env: dict[str, Any]) -> dict[str, str]:
    out: dict[str, str] = {}
    for key, value in (env or {}).items():
        k = str(key)
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k) or k in _ENV_DENY or k.startswith(_ENV_DENY_PREFIX):
            continue
        out[k] = str(value)
    return out


def skill_slug(name: str) -> str:
    slug = _SLUG_RE.sub("-", (name or "skill").lower()).strip("-")
    return slug or "skill"


class CPClient:
    def __init__(self, settings: Any, credential: str) -> None:
        self.base = str(getattr(settings, "control_plane_url", "") or "").rstrip("/")
        self.node_id = str(getattr(settings, "node_id", "") or "")
        self.credential = credential

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.credential}", "X-Node-Id": self.node_id,
                "Content-Type": "application/json"}

    def post(self, path: str, body: dict[str, Any], *, timeout: float = 30.0) -> Any:
        request = urllib.request.Request(
            f"{self.base}/team{path}", data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
            headers=self._headers(), method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                payload = json.loads(response.read() or b"{}")
        except urllib.error.HTTPError as error:
            try:
                payload = json.loads(error.read() or b"{}")
            except ValueError:
                payload = {}
            raise CPError(str(payload.get("error") or f"HTTP {error.code}"), str(payload.get("code") or ""),
                          error.code, payload.get("data")) from error
        except (urllib.error.URLError, OSError) as error:  # 连不上 / 超时：和 HTTP 错误一样按控制面问题（可重试）报
            raise CPError(f"control plane unreachable: {error}", "cp_unreachable") from error
        return payload.get("result") if isinstance(payload, dict) else payload

    def get(self, path: str, *, timeout: float = 30.0) -> Any:
        request = urllib.request.Request(f"{self.base}/team{path}", headers=self._headers(), method="GET")
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                payload = json.loads(response.read() or b"{}")
        except urllib.error.HTTPError as error:
            try:
                payload = json.loads(error.read() or b"{}")
            except ValueError:
                payload = {}
            raise CPError(str(payload.get("error") or f"HTTP {error.code}"), str(payload.get("code") or ""), error.code,
                          payload.get("data")) from error
        except (urllib.error.URLError, OSError) as error:
            raise CPError(f"control plane unreachable: {error}", "cp_unreachable") from error
        return payload.get("result") if isinstance(payload, dict) else payload

    def download(self, path: str, target: Path, *, timeout: float = 300.0) -> None:
        request = urllib.request.Request(f"{self.base}/team{path}", headers=self._headers(), method="GET")
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response, target.open("wb") as fh:
                shutil.copyfileobj(response, fh)
        except urllib.error.HTTPError as error:
            raise CPError(f"HTTP {error.code}", "", error.code) from error
        except (urllib.error.URLError, OSError) as error:
            raise CPError(f"control plane unreachable: {error}", "cp_unreachable") from error


class CPError(RuntimeError):
    def __init__(self, message: str, code: str = "", status: int = 0, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.status = status
        self.data = data


#: 工具输出预览的字节上限（Multica toolOutputPreviewBudget）；超出只回报这一段并标 output_truncated
TOOL_OUTPUT_PREVIEW_BYTES = 8192
#: 连续同类型的这两种消息在节点端拼成一条再封 seq
_MERGEABLE = ("text", "thinking")


def tool_output_preview(raw: str) -> tuple[str, bool]:
    """前 ``TOOL_OUTPUT_PREVIEW_BYTES`` 字节内最长的完整字符前缀，及是否丢了内容（Multica toolOutputPreview）。"""
    data = raw.encode("utf-8", "replace")
    if len(data) <= TOOL_OUTPUT_PREVIEW_BYTES:
        return raw, False
    return data[:TOOL_OUTPUT_PREVIEW_BYTES].decode("utf-8", "ignore"), True


class MessageSink:
    """执行日志批量回报，照 Multica daemon：约每 0.5 秒一批，第一条消息立即发；连续的 text / thinking
    先拼成一条，类型切换或 flush 时才封 seq；工具输出超 8192 字节只回报预览。会话 id 一拿到就回报（停在半路也能续接）。"""

    def __init__(self, cp: CPClient, run_id: str, *, raw_events: bool = False) -> None:
        self.cp = cp
        self.run_id = run_id
        # 对话运行把引擎通知原样交给桌面翻译层；任务运行保留既有摘要协议。
        self.raw_events = raw_events
        self._buf: list[dict[str, Any]] = []
        #: 还没封 seq 的连续 text / thinking：[type, 已拼内容]
        self._pending: list[str] | None = None
        self._lock = threading.Lock()
        self._seq = 0
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._first_visible = False
        self.session_id: str | None = None
        self.work_dir: str | None = None
        #: 拿到引擎会话号时回调（绑到 Server 会话，节点按调用记账）。
        self.on_session: Callable[[str], None] | None = None
        self._thread = threading.Thread(target=self._loop, name=f"team-msgs-{run_id[-8:]}", daemon=True)
        self._thread.start()

    def _seal_pending(self) -> None:
        """调用方持锁。"""
        if self._pending is None:
            return
        self._seq += 1
        self._buf.append({"seq": self._seq, "type": self._pending[0], "tool": "", "call_id": "",
                          "content": self._pending[1], "input": None, "output": "", "output_truncated": False})
        self._pending = None

    def message(self, type: str, *, tool: str = "", call_id: str = "", content: str = "",
                input: Any = None, output: str = "") -> None:
        if self.raw_events:
            return
        with self._lock:
            if type in _MERGEABLE:
                if not content:
                    return
                if self._pending is not None and self._pending[0] == type:
                    self._pending[1] += "\n\n" + content  # 引擎给的是整块文字，不是增量，块间补空行
                else:
                    self._seal_pending()
                    self._pending = [type, content]
            else:
                self._seal_pending()
                self._seq += 1
                output, truncated = tool_output_preview(output)
                self._buf.append({"seq": self._seq, "type": type, "tool": tool, "call_id": call_id,
                                  "content": content, "input": input, "output": output,
                                  "output_truncated": truncated})
            if not self._first_visible:
                self._first_visible = True
                self._wake.set()

    def raw_event(self, event: dict[str, Any]) -> None:
        """记录一条引擎原始通知，不合并、不截断、不改写字段。"""
        if not self.raw_events:
            return
        with self._lock:
            self._seq += 1
            self._buf.append({"seq": self._seq, "type": "raw_event", "raw_event": event,
                              "tool": "", "call_id": "", "content": "", "input": None,
                              "output": "", "output_truncated": False})
            self._first_visible = True
            self._wake.set()

    def ask_user_question(self, question: dict[str, Any]) -> dict[str, Any]:
        """把引擎反向提问交给控制面，等待桌面回答；节点离线时由调用方按运行恢复。"""
        self.cp.post(f"/node/v1/runs/{self.run_id}/question", {"question": question})
        deadline = time.monotonic() + 30 * 60
        while time.monotonic() < deadline:
            result = self.cp.get(f"/node/v1/runs/{self.run_id}/question", timeout=35) or {}
            if result.get("answer") is not None:
                return {"answer": result["answer"]}
            time.sleep(1.0)
        return {"answer": None, "reason": "question_timeout"}

    def session(self, session_id: str) -> None:
        self.session_id = session_id
        if self.on_session is not None:
            try:
                self.on_session(session_id)
            except Exception:  # noqa: BLE001 - 绑不上就在结束时按整轮记账
                log.warning("team run %s: usage bind failed", self.run_id, exc_info=True)
        try:
            self.cp.post(f"/node/v1/runs/{self.run_id}/session", {"session_id": session_id, "work_dir": self.work_dir})
        except Exception:  # noqa: BLE001 - 结束时还会再报一次
            log.warning("team run %s: session report failed", self.run_id)

    def flush(self) -> None:
        with self._lock:
            self._seal_pending()
            batch, self._buf = self._buf, []
        if not batch:
            return
        try:
            self.cp.post(f"/node/v1/runs/{self.run_id}/messages", {"messages": batch})
        except Exception:  # noqa: BLE001 - 放回去下次再发
            with self._lock:
                self._buf = batch + self._buf

    def _loop(self) -> None:
        while not self._stop.is_set():
            self._wake.wait(MESSAGE_FLUSH_SEC)
            self._wake.clear()
            if not self._stop.is_set():
                self.flush()

    def close(self) -> None:
        self._stop.set()
        self._wake.set()
        # 后台线程已停：最后一批（通常是最终回答）发不出去就隔一会儿再试，控制面短暂抖动不丢消息
        for delay in CLOSE_FLUSH_RETRY_SEC:
            time.sleep(delay)
            self.flush()
            with self._lock:
                if not self._buf:
                    return
        log.warning("team run %s: %d messages dropped", self.run_id, len(self._buf))


class RunExecution(threading.Thread):
    def __init__(self, runner: "TeamRunner", payload: dict[str, Any]) -> None:
        super().__init__(name=f"team-run-{str(payload.get('run_id'))[-8:]}", daemon=True)
        self.runner = runner
        self.payload = payload
        self.run_id = str(payload["run_id"])
        self.status = "dispatched"
        self.turn: Any = None
        self.cancelled = threading.Event()
        #: turn 建好前到的插话；和 turn 赋值共用一把锁，不会在「取走队列」和「turn 已赋值」之间丢一条
        self._steer_lock = threading.Lock()
        self._pending_steers: list[tuple[str, str]] = []

    # -- 外部命令 --

    def cancel(self) -> None:
        self.cancelled.set()
        if self.turn is not None:
            self.turn.interrupt()

    def steer(self, supplement_id: str, text: str) -> None:
        with self._steer_lock:
            if self.turn is None:
                self._pending_steers.append((supplement_id, text))
                return
        delivered = bool(self.turn.steer(text))
        self._ack(supplement_id, delivered, None if delivered else "turn_not_started")

    def _steer_when_ready(self, supplement_id: str, text: str) -> None:
        """turn 建好前到的插话：等引擎这一轮真正开始（query 启动可能要很久）再投，等不到才报没送达。"""
        deadline = time.monotonic() + PENDING_STEER_WAIT_SEC
        while True:
            if self.turn.steer(text):
                self._ack(supplement_id, True, None)
                return
            if self.status == "finished" or time.monotonic() > deadline:
                self._ack(supplement_id, False, "turn_not_started")
                return
            time.sleep(1.0)

    def _ack(self, supplement_id: str, delivered: bool, error: str | None) -> None:
        try:
            self.runner.cp.post(f"/node/v1/supplements/{supplement_id}/ack", {"delivered": delivered, "error": error})
        except Exception:  # noqa: BLE001
            log.warning("team supplement ack failed: %s", supplement_id)

    # -- 执行 --

    def run(self) -> None:
        sink = MessageSink(self.runner.cp, self.run_id, raw_events=self.payload.get("kind") == "chat")
        result: TurnResult | None = None
        node_session_id: str | None = None
        cwd: str | None = None
        branch: str | None = None
        op = None
        prepared: dict[str, Any] = {}
        gc_dir: str | None = None
        try:
            op = self.runner.operator_for(self.payload)
            gc_dir = self.runner.gc.enter(op, self.payload)
            prepared = self.runner.prepare_workspace(op, self.payload)
            cwd, branch = prepared["cwd"], prepared.get("branch")
            sink.work_dir = cwd
            node_session_id = self.runner.create_session(op, prepared["workspace"], self.payload)
            sink.on_session = lambda sid, op=op, nsid=node_session_id: self.runner.store.bind_usage_session(
                op, nsid, sid)
            self.runner.ensure_quota(op)
            if self.cancelled.is_set():
                raise EngineError("stopped", "cancelled")
            self.runner.cp.post(f"/node/v1/runs/{self.run_id}/start",
                                {"node_session_id": node_session_id, "work_dir": cwd, "branch_name": branch})
            self.status = "running"
            req = self.runner.build_turn_request(op, self.payload, cwd=cwd, node_session_id=node_session_id,
                                                 ssh=prepared.get("ssh"))
            turn = make_turn(
                self.payload["engine"], ccmgr=self.runner.ccmgr, codex=self.runner.codex, operator=op, req=req,
                sink=sink, shell_env={**req.env},
            )
            with self._steer_lock:
                self.turn = turn
                pending, self._pending_steers = self._pending_steers, []
            if self.cancelled.is_set():  # cancel() 在 turn 建好前到达时只置了标志
                raise EngineError("stopped", "cancelled")
            for sup_id, text in pending:
                threading.Thread(target=self._steer_when_ready, args=(sup_id, text), daemon=True,
                                 name=f"team-steer-{self.run_id[-8:]}").start()
            result = self.turn.run()
        except EngineError as error:
            result = TurnResult(failure_reason=error.reason, error=str(error))
        except CPError as error:
            result = TurnResult(failure_reason="runtime_recovery", error=f"control plane: {error}")
        except Exception as error:  # noqa: BLE001 - 一次运行出错不能拖垮节点
            log.exception("team run %s crashed", self.run_id)
            result = TurnResult(failure_reason="environment_prepare_failed", error=str(error))
        finally:
            sink.close()
        assert result is not None
        try:
            self._wrap_up(op, result, sink, node_session_id=node_session_id, cwd=cwd, branch=branch,
                          prepared=prepared, gc_dir=gc_dir)
        finally:
            # 收尾哪一步抛了也要结束：否则节点一直把它报成 running，控制面不会判失败
            self.status = "finished"

    def _wrap_up(self, op: Any, result: TurnResult, sink: "MessageSink", *, node_session_id: str | None,
                 cwd: str | None, branch: str | None, prepared: dict[str, Any], gc_dir: str | None) -> None:
        def guarded(label: str, fn: Callable[[], Any]) -> Any:
            try:
                return fn()
            except Exception:  # noqa: BLE001 - 收尾的某一步失败不能挡住结果上报
                log.exception("team run %s: %s failed", self.run_id, label)
                return None

        if result.session_id is None:
            result.session_id = sink.session_id
        if op is not None and not self.cancelled.is_set() and (
            result.failure_reason == QUOTA_WINDOW_EXHAUSTED or result.interrupted
        ):
            # 节点因额度叫停：Claude 的结果带着标记，Codex 只看得到这一轮被打断（runner 自己没停它）。
            guarded("quota stop check", lambda: self.runner.mark_quota_stop(op, result))
        if op is not None and node_session_id:
            guarded("usage record", lambda: self.runner.record_usage(op, node_session_id, self.payload, result))
        if branch and cwd and op is not None:
            guarded("commit leftovers", lambda: self.runner.commit_leftovers(
                op, cwd, self.payload, repo=prepared.get("repo"), branch=branch, base_ref=prepared.get("base_ref")))
        if gc_dir is not None:
            guarded("workspace release", lambda: self.runner.gc.leave(op, self.payload, gc_dir))
        body = {"session_id": result.session_id, "work_dir": cwd, "usage": result.usage, "branch_name": branch}
        if branch and cwd and op is not None:
            body.update(guarded("changed files", lambda: self.runner.changed_files(
                op, cwd, base_ref=prepared.get("base_ref"))) or {})
        try:
            if self.cancelled.is_set() or result.interrupted:
                self.runner.cp.post(f"/node/v1/runs/{self.run_id}/complete", {**body, "output": result.output})
            elif result.failure_reason:
                log.warning("team run %s failed: %s %s", self.run_id, result.failure_reason, (result.error or "")[:500])
                self.runner.cp.post(f"/node/v1/runs/{self.run_id}/fail",
                                    {**body, "failure_reason": result.failure_reason, "error": result.error or ""})
            else:
                self.runner.cp.post(f"/node/v1/runs/{self.run_id}/complete", {**body, "output": result.output})
        except Exception:  # noqa: BLE001 - 报不上去：CP 会按节点没报判 runtime_recovery 重试
            log.exception("team run %s: final report failed", self.run_id)


class TeamRunner:
    def __init__(self, *, settings: Any, store: Any, ccmgr: Any, codex: Any, credential: str,
                 provision: Any = None) -> None:
        self.settings = settings
        #: (user_id) -> 结果；数字员工刚建好、投影推送时的供给还没完成就被派了活时补一次
        self.provision = provision
        self.store = store
        self.ccmgr = ccmgr
        self.codex = codex
        self.cp = CPClient(settings, credential)
        self.executions: dict[str, RunExecution] = {}
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        #: 第 28 项：工位回收，也是运行在用目录的登记处
        self.gc = gc.TeamGC(settings=settings, store=store, cp=self.cp)

    # -- 轮询 --

    def start(self) -> None:
        if self._thread is not None or not self.cp.base or not self.cp.node_id:
            return
        self._thread = threading.Thread(target=self._loop, name="team-runner", daemon=True)
        self._thread.start()
        self.gc.start()

    def stop(self) -> None:
        self._stop.set()
        self.gc.stop()

    def stop_operator(self, op: Any, timeout: float = 30.0) -> None:
        """删号 / 停用前调：取消这个数字员工在本节点上的运行并等线程收尾，免得收尾时按旧账号把目录建回来。"""
        ids = {str(op.id), str(op.name)}
        with self._lock:
            mine = [e for e in self.executions.values()
                    if str((e.payload.get("employee") or {}).get("user_id") or "") in ids and e.is_alive()]
        for execution in mine:
            execution.cancel()
        deadline = time.monotonic() + timeout
        for execution in mine:
            execution.join(max(0.0, deadline - time.monotonic()))

    def _active(self) -> list[dict[str, str]]:
        with self._lock:
            for run_id in [r for r, e in self.executions.items() if e.status == "finished"]:
                self.executions.pop(run_id, None)
            return [{"run_id": r, "status": e.status} for r, e in self.executions.items()]

    def _loop(self) -> None:
        backoff = 1.0
        while not self._stop.is_set():
            try:
                result = self.cp.post("/node/v1/poll", {"runs": self._active(), "wait_sec": POLL_WAIT_SEC},
                                      timeout=POLL_WAIT_SEC + 15)
                backoff = 1.0
                for command in (result or {}).get("commands") or []:
                    self.handle(command)
            except Exception as error:  # noqa: BLE001
                log.warning("team poll failed: %s", error)
                self._stop.wait(backoff)
                backoff = min(backoff * 2, 30.0)

    def handle(self, command: dict[str, Any]) -> None:
        kind = command.get("type")
        if kind == "run":
            payload = command.get("run") or {}
            execution = RunExecution(self, payload)
            with self._lock:
                self.executions[execution.run_id] = execution
            execution.start()
        elif kind == "cancel":
            with self._lock:
                execution = self.executions.get(str(command.get("run_id")))
            if execution is not None:
                # interrupt 要等引擎回话：放到线程里，别让 poll 停下来（停久了控制面会判节点离线）
                threading.Thread(target=execution.cancel, daemon=True, name=f"team-cancel-{execution.run_id[-8:]}").start()
        elif kind == "steer":
            with self._lock:
                execution = self.executions.get(str(command.get("run_id")))
            if execution is None:
                return
            # 投递要等引擎回话（最长几十秒）：放到线程里，别让 poll 停下来
            threading.Thread(target=execution.steer, daemon=True, name=f"team-steer-{execution.run_id[-8:]}",
                             args=(str(command.get("supplement_id")),
                                   str(command.get("text") or command.get("content") or ""))).start()

    # -- 准备 --

    def operator_for(self, payload: dict[str, Any]) -> Any:
        from awb_common.isolation import ensure_os_tree

        user_id = str((payload.get("employee") or {}).get("user_id") or "")
        # 节点 operators 表的 name 是控制面 user id（主键另有一套），两种都认，与 auth 一致
        op = self.store.get_operator(user_id) or self.store.get_operator_by_name(user_id)
        if op is None or not op.active:
            raise EngineError("digital employee is not provisioned on this node", "environment_prepare_failed")
        if not self._unix_user_exists(op) and self.provision is not None:
            result = self.provision(user_id)
            if isinstance(result, dict) and result.get("ok") is False:
                raise EngineError(f"provision failed: {result.get('error')}", "environment_prepare_failed")
            op = self.store.get_operator_by_name(user_id) or op
        ensure_os_tree(op, self.settings)
        return op

    @staticmethod
    def _unix_user_exists(op: Any) -> bool:
        import pwd

        try:
            pwd.getpwnam(str(op.unix_user or ""))
            return True
        except KeyError:
            return False

    def _workspace(self, op: Any, name: str) -> Any:
        ws = self.store.get_workspace(op, name)
        if ws is None:
            return self.store.create_workspace(op, name)
        path = Path(ws.path)
        if not path.exists() and not path.is_symlink():  # 回收（gc.py）删了目录，账本行还在
            from awb_common.ownership import chown_path_to_operator

            path.mkdir(parents=True, exist_ok=True)
            chown_path_to_operator(path, uid=op.unix_uid, gid=op.unix_gid, mode=0o755)
        return ws

    def prepare_workspace(self, op: Any, payload: dict[str, Any]) -> dict[str, Any]:
        spec = payload.get("workspace") or {}
        kind = spec.get("type") or "scratch"
        name = gc.workspace_name(payload)
        self.materialize_skills(op, payload.get("skills") or [])
        self.apply_disabled_skills(op, payload.get("disabled_skills") or [])
        if kind == "git":
            from awb_node.team import repos

            info = repos.prepare_project_workspace(
                self.settings, self.store, op, workspace=name, source="git",
                git_url=spec.get("git_url"), ref=spec.get("ref") or None,
                env=filter_custom_env(payload.get("env") or {}), gitlab_hosts=payload["gitlab_hosts"],
            )
            branch = spec.get("branch")
            cwd = str(info["path"])
            if branch and info.get("is_git"):
                cwd = str(repos.ensure_issue_worktree(self.settings, op, info["path"], branch,
                                                      base_ref=info.get("base_ref")))
            return {"cwd": cwd, "workspace": self._workspace(op, name), "branch": branch,
                    "repo": str(info["path"]), "base_ref": info.get("base_ref")}
        if kind == "dir":
            from awb_node.team import repos

            blob_path = None
            source = spec.get("source") or "empty"
            try:
                if source == "upload" and spec.get("blob_id"):
                    # 下到节点自己的临时目录：operator 可写的 home/tmp 里，root 写文件会跟着它放的软链走
                    fd, name_ = tempfile.mkstemp(prefix=f"team-{payload['run_id'][-12:]}-", suffix=".zip")
                    os.close(fd)
                    blob_path = Path(name_)
                    self.cp.download(f"/node/v1/blobs/{spec['blob_id']}", blob_path)
                info = repos.prepare_project_workspace(self.settings, self.store, op, workspace=name, source=source,
                                                       blob_path=blob_path)
            finally:
                if blob_path is not None:
                    blob_path.unlink(missing_ok=True)
            return {"cwd": str(info["path"]), "workspace": self._workspace(op, name)}
        ws = self._workspace(op, name)
        out: dict[str, Any] = {"cwd": str(ws.path), "workspace": ws}
        if kind == "ssh":
            out["ssh"] = spec.get("ssh") or {}
        return out

    def materialize_skills(self, op: Any, skills: list[dict[str, Any]]) -> None:
        """团队空间 Skills 落到数字员工 user scope 的原生目录：~/.agents/skills/team-<slug>（Codex 经
        codex-home 链接可见）+ ~/.claude/skills/team-<slug> 链接（Claude）。不在本次清单的 team-* 清掉。

        HOME 归 operator，任何一级都可能被换成软链：全程从 HOME 的目录 fd 逐级 O_NOFOLLOW 打开、按名字写，
        root 不会顺着软链写到别处或把别处 chown 给 operator。"""
        from awb_common.ownership import (
            chown_name_to_operator,
            open_operator_dir,
            remove_operator_entry,
            write_operator_file,
        )

        uid, gid = op.unix_uid, op.unix_gid
        home = Path(op.home_dir)
        agents_fd = open_operator_dir(home, (".agents", "skills"), uid=uid, gid=gid)
        try:
            claude_fd = open_operator_dir(home, (".claude", "skills"), uid=uid, gid=gid)
        except BaseException:
            os.close(agents_fd)
            raise
        try:
            wanted: set[str] = set()
            for skill in skills:
                # 控制面给的 slug 已去重（中文名、撞名）；老控制面没给就按名字算
                slug = "team-" + skill_slug(str(skill.get("slug") or skill.get("name") or ""))
                wanted.add(slug)
                files = {"SKILL.md": str(skill.get("content") or "")}
                for f in skill.get("files") or []:
                    rel = str(f.get("path") or "").lstrip("/")
                    if rel and rel != "SKILL.md" and ".." not in Path(rel).parts:
                        files[rel] = str(f.get("content") or "")
                # 整份重建：原来是目录就删掉重写，是软链就只删链接本身
                remove_operator_entry(agents_fd, slug)
                for rel, content in files.items():
                    *dirs, name = Path(rel).parts
                    dir_fd = open_operator_dir(agents_fd, (slug, *dirs), uid=uid, gid=gid)
                    try:
                        write_operator_file(dir_fd, name, content.encode("utf-8"), uid=uid, gid=gid)
                    finally:
                        os.close(dir_fd)
                remove_operator_entry(claude_fd, slug)
                os.symlink(str(home / ".agents" / "skills" / slug), slug, dir_fd=claude_fd)
                chown_name_to_operator(claude_fd, slug, uid=uid, gid=gid)
            for base_fd in (agents_fd, claude_fd):
                for entry in os.listdir(base_fd):
                    if entry.startswith("team-") and entry not in wanted:
                        try:
                            remove_operator_entry(base_fd, entry)
                        except OSError:
                            log.warning("stale team skill %s not removed", entry, exc_info=True)
        finally:
            os.close(agents_fd)
            os.close(claude_fd)

    def apply_disabled_skills(self, op: Any, disabled: list[str]) -> None:
        """把工位里自带的 skill 开关对齐到这个数字员工的停用名单（两个引擎一起）。复用桌面技能开关
        ``fsmod.set_skill_enabled``：Claude 写 ``settings.json`` 的 ``skillOverrides``，Codex 写 ``config.toml`` 的
        ``[[skills.config]] enabled=false``。HOME 只归这个数字员工，名单外的一律打开；``team-*`` 是团队空间 Skills，不管。

        Claude 另照 Multica ``prepareClaudeSkillSettings``（``execenv/runtime_skill_policy.go``）给每个停用名加
        ``permissions.deny`` 的 ``Skill(name)`` / ``Skill(name *)``，模型硬调也被拒。Codex 没有按 skill 的权限规则，
        Multica 也只写 ``[[skills.config]]``。"""
        from awb_node.workspace import fs as fsmod

        off = {str(n) for n in disabled if not str(n).startswith("team-")}
        self._sync_claude_skill_deny(fsmod, op, off)
        kw = {"home_dir": Path(op.home_dir), "owner_uid": op.unix_uid, "owner_gid": op.unix_gid}
        changed = False
        for agent in ("claude-code", "codex"):
            for item in fsmod.list_agent_skills(agent=agent, scopes=["user"], **kw)["skills"]:
                name = str(item["name"])
                if item.get("kind") != "skill" or name.startswith("team-"):
                    continue
                if bool(item.get("enabled", True)) == (name in off):
                    fsmod.set_skill_enabled(name=name, enabled=name not in off, **kw)
                    changed = True
        if changed and self.codex is not None:
            try:
                if self.codex.daemon_running(op):
                    self.codex.apply_plugin_config(op)
            except Exception:  # noqa: BLE001 - 下一次起 codex 会读到同一份配置
                log.exception("codex skill config reload failed")

    @staticmethod
    def _sync_claude_skill_deny(fsmod: Any, op: Any, off: set[str]) -> None:
        """``Skill(...)`` 拒绝规则只由这里写，整份按停用名单重建；别的 deny 规则原样保留。
        settings.json 在 operator 的 HOME 里，读写都不跟软链（换成软链就当没有、写时删掉链接本身）。"""
        from awb_common.ownership import open_operator_dir, read_operator_file, write_operator_file

        home = Path(op.home_dir)
        path = fsmod._claude_settings_json_path(home)
        dir_fd = open_operator_dir(home, path.parent.relative_to(home).parts, uid=op.unix_uid, gid=op.unix_gid)
        try:
            raw = read_operator_file(dir_fd, path.name)
            try:
                data = json.loads(raw) if raw else {}
            except ValueError:
                data = {}
            if not isinstance(data, dict):
                data = {}
            perms = data.get("permissions") if isinstance(data.get("permissions"), dict) else {}
            current = [r for r in perms.get("deny") or [] if isinstance(r, str)]
            kept = [r for r in current if not r.startswith("Skill(")]
            wanted = kept + [rule for n in sorted(off) for rule in (f"Skill({n})", f"Skill({n} *)")]
            if wanted == current:
                return
            perms = {**perms, "deny": wanted} if wanted else {k: v for k, v in perms.items() if k != "deny"}
            if perms:
                data["permissions"] = perms
            else:
                data.pop("permissions", None)
            write_operator_file(dir_fd, path.name, (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
                                uid=op.unix_uid, gid=op.unix_gid)
        finally:
            os.close(dir_fd)

    def create_session(self, op: Any, workspace: Any, payload: dict[str, Any]) -> str:
        title = f"[team] {payload.get('kind')} {payload.get('issue_id') or payload.get('chat_id') or payload['run_id']}"
        row = self.store.create_session(op, workspace, title=title[:200], engine=payload["engine"])
        return str(row["id"])

    def ensure_quota(self, op: Any) -> None:
        """Beatrice 自己的 5 小时额度闸（和 Solo 同一个桶，两个引擎共用）。用尽是 ``quota.window_exhausted``，
        和供应商余额不足（``agent_error.provider_quota_limit``）分开；报错尾巴带 ``resets_at=<ISO>``，桌面据此显示几点恢复。"""
        from awb_common.quota.token import TokenQuotaError, current_window, ensure_can_send

        try:
            ensure_can_send(op, self.store)
        except TokenQuotaError as error:
            raise EngineError(window_exhausted_error(str(error), current_window()[1]), QUOTA_WINDOW_EXHAUSTED) from error

    def mark_quota_stop(self, op: Any, result: TurnResult) -> bool:
        """节点因额度叫停了这次运行：把结果改成 ``quota.window_exhausted``（报错尾巴带恢复时间），
        控制面据此排到恢复时刻重跑。返回改没改。

        额度没用完就原样不动：Codex 被打断但不是额度的原因，照旧按完成处理。
        """
        from awb_common.quota.token import current_window
        from awb_node.quota_stop import exceeded

        try:
            hit = exceeded(op, self.store)
        except Exception:  # noqa: BLE001 - 判定失败就按原结果报
            log.warning("team quota check failed", exc_info=True)
            hit = None
        if hit is None:
            return False
        result.failure_reason = QUOTA_WINDOW_EXHAUSTED
        result.error = window_exhausted_error(hit[0], current_window()[1])
        result.interrupted = False
        return True

    def build_turn_request(self, op: Any, payload: dict[str, Any], *, cwd: str, node_session_id: str,
                           ssh: dict[str, Any] | None) -> TurnRequest:
        from awb_common.isolation import _host_bin
        from awb_node.session.operator_path import resolve_operator_path

        engine = payload["engine"]
        env = filter_custom_env(payload.get("env") or {})
        env["PATH"] = resolve_operator_path(self.settings, op, engine=engine)
        # 两个引擎都走 req.env（Claude 进程环境 / Codex shell_environment_policy.set）；自定义环境变量里的同名键不算
        from awb_node.team.repos import COAUTHOR_ENV

        env.pop(COAUTHOR_ENV, None)
        if payload.get("coauthor"):
            env[COAUTHOR_ENV] = str(payload["coauthor"])
        python = str(_host_bin("python3") or _host_bin("python") or "python3")
        port = int(getattr(self.settings, "port", 8788) or 8788)
        mcp: dict[str, dict[str, Any]] = {
            "beatrice_team": {
                "command": python,
                "args": [MCP_TEAM_SCRIPT],
                "env": {"BEATRICE_TEAM_URL": f"http://127.0.0.1:{port}/internal/team",
                        "BEATRICE_TEAM_TOKEN": str(payload.get("run_token") or "")},
            },
            "beatrice_ssh": {"command": "node", "args": [MCP_SSH_BUNDLE, "--session", node_session_id]},
        }
        brief_parts = [str(payload.get("brief") or "")]
        memory = payload.get("memory") or {}
        if memory.get("enabled") and memory.get("scope_key"):
            mcp["beatrice_memory"] = {"command": "node",
                                      "args": ["--no-warnings", MCP_MEMORY_BUNDLE, "--scope", str(memory["scope_key"])]}
            rules = _memory_rules()
            if rules:
                brief_parts.append(rules)
            index = self._memory_index(op, str(memory["scope_key"]))
            if index:
                brief_parts.append(index)
        if engine == "claude":  # Codex 自带生图工具
            from awb_node import image_tool

            try:
                if image_tool.available():
                    image_tool.write_access(self.settings, op)
                    mcp[image_tool.MCP_SERVER] = {"command": python,
                                                  "args": [image_tool.MCP_SCRIPT, "--session", node_session_id],
                                                  "env": dict(mcp["beatrice_team"]["env"])}
            except Exception:  # noqa: BLE001 - 生图只是可选工具，不能拖垮这次运行
                log.exception("team run %s: image tool unavailable", payload.get("run_id"))
        for name, cfg in (payload.get("mcp_servers") or {}).items():
            if not isinstance(cfg, dict) or name in mcp:
                continue
            if cfg.get("command"):
                mcp[str(name)] = {"command": str(cfg["command"]), "args": [str(a) for a in cfg.get("args") or []],
                                  "env": {str(k): str(v) for k, v in (cfg.get("env") or {}).items()}}
            elif cfg.get("url"):
                # 远程（Streamable HTTP / SSE）：Codex 存成 http_headers，Multica 规范写法是 headers，两种都认
                headers = cfg.get("headers") or cfg.get("http_headers") or {}
                kind = str(cfg.get("type") or "").strip().lower()
                mcp[str(name)] = {"type": "sse" if kind == "sse" else "http", "url": str(cfg["url"]),
                                  "headers": {str(k): str(v) for k, v in headers.items()} if isinstance(headers, dict) else {}}
        # 目标限定了可连的 SSH 主机时，非 SSH 项目的会话也要写 target 文件，名单才到得了 beatrice_ssh
        allowed_hosts = payload.get("ssh_allowed_hosts")
        allowed_hosts = [str(h) for h in allowed_hosts] if isinstance(allowed_hosts, list) else None
        if ssh and ssh.get("host_id"):
            self._bind_ssh_target(op, node_session_id, str(ssh["host_id"]), str(ssh.get("dir") or ""), allowed_hosts)
            brief_parts.append(
                "## SSH Project\n\n"
                f"This project lives on the remote machine `{ssh['host_id']}` in `{ssh.get('dir') or '~'}`. "
                "Your local working directory is only a scratch area: read, edit and run things on the remote "
                "machine through the `beatrice_ssh` MCP tools (its default target is already set to this host and "
                "directory)."
            )
        elif allowed_hosts is not None:
            self._bind_ssh_target(op, node_session_id, "", "", allowed_hosts)
        resume = payload.get("resume") or {}
        resume_id = resume.get("session_id") or None
        prompt = str(payload.get("prompt") or "")
        # Claude 的转录按工作目录存：任务换了项目、目录变了，旧会话在新目录里找不到。运行前就丢掉它，
        # 用完整提示词开新会话（Multica 在目录对不上时同样先丢会话、不先失败再重试）。Codex 的会话按线程号存，不看目录。
        prior_dir = resume.get("work_dir")
        if resume_id and engine == "claude" and prior_dir and os.path.realpath(prior_dir) != os.path.realpath(cwd):
            log.info("team run %s: dropping claude session %s, work dir moved %s -> %s",
                     payload.get("run_id"), resume_id, prior_dir, cwd)
            resume_id, prompt = None, str(payload["fresh_prompt"])
        return TurnRequest(
            session_key=f"team-{payload['run_id']}",
            cwd=cwd,
            model=self.resolve_model(op, engine, str(payload.get("model") or "")),
            prompt=prompt,
            brief="\n\n".join(p for p in brief_parts if p.strip()),
            env=env,
            mcp_servers=mcp,
            resume_id=resume_id,
            effort=str(payload.get("effort") or ""),
            extra_options=self._claude_options() if engine == "claude" else {},
        )

    @staticmethod
    def _claude_options() -> dict[str, Any]:
        # 打包进 cc-mgr 的 SDK 找不到本平台的 claude 原生 CLI，要显式给路径（桌面同样从 agent_capabilities 取）
        from awb_common.engine.models import _resolve_absolute

        return {"pathToClaudeCodeExecutable": _resolve_absolute("AWB_CLAUDE_BIN", "claude") or "/usr/bin/claude"}

    def resolve_model(self, op: Any, engine: str, model: str) -> str:
        """没选模型用 Server 模型目录给这个引擎的默认（按它的模型分组过滤）；选了但整份目录里都没有（下架、隐藏、
        根本不存在）直接按模型不可用失败，不交给网关——网关对不认识的模型常回 500，会被当成供应商故障。
        选了的只对整份目录、不按分组过滤：员工 AI 账号的分组和所有者选模型时看到的不是一份。目录读不出来时不拦。"""
        from awb_common.engine.models import list_models

        if model:
            try:
                ids = {str((m or {}).get("id") or "") for m in list_models(engine=engine).get("models") or []}
            except Exception:  # noqa: BLE001
                ids = set()
            if ids and model not in ids:
                raise EngineError(f"model {model} is not available for {engine}",
                                  "agent_error.model_not_found_or_unavailable")
            return model
        try:
            catalog = list_models(operator=op, engine=engine)
        except Exception:  # noqa: BLE001
            catalog = {}
        default = str(catalog.get("default") or "")
        if not default:
            models = catalog.get("models") or []
            default = str((models[0] or {}).get("id") or "") if models else ""
        if not default:
            raise EngineError(f"no model available for {engine}", "agent_error.model_not_found_or_unavailable")
        return default

    def _memory_index(self, op: Any, scope: str) -> str:
        try:
            from awb_node.tools.memory import run_memory_cli

            result = run_memory_cli(self.settings, op, {"op": "index", "scope": scope})
        except Exception:  # noqa: BLE001 - 记忆读不到不挡执行
            return ""
        if isinstance(result, dict):
            return str(result.get("index") or result.get("content") or "")
        return str(result or "")

    def _bind_ssh_target(self, op: Any, session_id: str, host: str, cwd: str,
                         allowed_hosts: list[str] | None = None) -> None:
        from awb_common.ownership import chown_fd_to_operator, open_operator_dir, write_operator_file

        # state/ 归 operator：逐级不跟软链打开，target 目录 0700、文件 0600，MCP 以 operator 身份读
        dir_fd = open_operator_dir(Path(op.home_dir).parent, ("state", "ssh", "targets"),
                                   uid=op.unix_uid, gid=op.unix_gid, mode=0o700)
        try:
            os.fchmod(dir_fd, 0o700)
            chown_fd_to_operator(dir_fd, uid=op.unix_uid, gid=op.unix_gid)
            data = {**({"host": host} if host else {}), **({"cwd": cwd} if cwd.startswith("/") else {}),
                    **({"allowedHosts": allowed_hosts} if allowed_hosts is not None else {})}
            write_operator_file(dir_fd, f"{session_id}.json", json.dumps(data).encode("utf-8"),
                                uid=op.unix_uid, gid=op.unix_gid, mode=0o600)
        finally:
            os.close(dir_fd)

    def record_usage(self, op: Any, node_session_id: str, payload: dict[str, Any], result: TurnResult) -> None:
        if self.store.session_is_metered(op.id, node_session_id):
            # 引擎会话号绑过了：用量由节点按调用记（usage_meter），这里只同步 resume 标识。
            if result.session_id:
                try:
                    self.store.sync_session_resume(op, node_session_id, payload["engine"], result.session_id)
                except Exception:  # noqa: BLE001
                    log.exception("team run %s: resume sync failed", payload.get("run_id"))
            return
        usage = result.usage or {}
        tokens = sum(int(usage.get(k) or 0) for k in ("input_tokens", "output_tokens", "cache_read_tokens",
                                                       "cache_creation_tokens"))
        if not tokens:
            return
        try:
            self.store.record_usage(
                op, input_tokens=int(usage.get("input_tokens") or 0), output_tokens=int(usage.get("output_tokens") or 0),
                cache_read_tokens=int(usage.get("cache_read_tokens") or 0),
                cache_creation_tokens=int(usage.get("cache_creation_tokens") or 0),
                total_cost_usd=float(usage.get("cost_usd") or 0) or None, model=str(payload.get("model") or "") or None,
                session_id=node_session_id, resume_id=result.session_id,
            )
            from awb_common.quota.token import current_window, record

            record(op, self.store, tokens=tokens, window_start=current_window()[0])
        except Exception:  # noqa: BLE001 - 记账失败不影响回报
            log.exception("team run %s: usage record failed", payload.get("run_id"))

    def changed_files(self, op: Any, cwd: str, *, base_ref: str | None) -> dict[str, Any]:
        """任务分支相对基点 merge-base 的改动文件（改名按两边各算一条）。算不出就返回空字典，不挡上报。"""
        try:
            from awb_node.team import repos

            for base in ([base_ref] if base_ref else []) + ["origin/HEAD", "origin/main", "origin/master"]:
                code, out = repos._git(self.settings, op, Path(cwd), "merge-base", base, "HEAD", check=False)  # noqa: SLF001
                if code == 0 and out.strip():
                    break
            else:
                return {}
            _, diff = repos._git(self.settings, op, Path(cwd), "diff", "--name-only", "--no-renames", "-z",  # noqa: SLF001
                                 out.strip(), "HEAD")
            files = [f for f in diff.split("\0") if f]
            if len(files) > CHANGED_FILES_LIMIT:
                return {"changed_files": files[:CHANGED_FILES_LIMIT], "changed_files_truncated": True}
            return {"changed_files": files}
        except Exception:  # noqa: BLE001
            log.exception("team changed files failed in %s", cwd)
            return {}

    def commit_leftovers(self, op: Any, cwd: str, payload: dict[str, Any], *, repo: str | None, branch: str,
                         base_ref: str | None) -> None:
        """照 Multica：数字员工没提交的改动提交到它的任务分支上，不静默丢东西；
        没产生任何改动的运行不留分支。"""
        try:
            from awb_node.team import repos

            name = str((payload.get("employee") or {}).get("name") or "Beatrice")
            username = str((payload.get("employee") or {}).get("username") or "employee")
            identity = [("user.name", name), ("user.email", f"{username}@beatrice.invalid")]
            _, status = repos._git(self.settings, op, Path(cwd), "status", "--porcelain", check=False)  # noqa: SLF001
            if status.strip():
                repos._git(self.settings, op, Path(cwd), "add", "-A")  # noqa: SLF001
                message = f"Beatrice: uncommitted changes from run {payload['run_id']}"
                if payload.get("coauthor"):
                    message += f"\n\n{payload['coauthor']}"
                repos._git(self.settings, op, Path(cwd), "commit", "-m", message, config=identity)  # noqa: SLF001
            elif repo:
                repos.drop_empty_issue_branch(self.settings, op, repo, branch, base_ref=base_ref)
        except Exception:  # noqa: BLE001 - 提交不了就保留 worktree，下一轮还能看到
            log.exception("team run %s: commit leftovers failed", payload.get("run_id"))

    # -- 回环工具代理（MCP → 节点 → CP） --

    def proxy_tool(self, body: dict[str, Any]) -> Any:
        if body.get("list"):
            return self.cp.post("/node/v1/tools/list", {"token": body.get("token"), "category": body.get("category")})
        return self.cp.post("/node/v1/tool", {"token": body.get("token"), "name": body.get("name"),
                                              "args": body.get("args") or {}}, timeout=120)
