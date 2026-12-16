#!/usr/bin/env python3
"""beatrice_team：数字员工回写任务的 stdio MCP server（只用标准库）。

在数字员工的沙箱里由引擎拉起（Claude Code / Codex 都原生支持 MCP），只暴露两个入口工具：

- ``list_tools({category?})``：不给类别返回各类别和工具数；给了返回该类工具的 name / description / input_schema
- ``call_tool({name, args})``：调用具体工具，结果是 JSON 文本；出错时带 code / message / data
  （INVALID_ARGS 带 schema、UNKNOWN_TOOL 带 available），模型据此自己改参数重试

请求经节点回环 ``$BEATRICE_TEAM_URL/{tool,tools/list}`` 转发到控制面，身份由控制面按
``$BEATRICE_TEAM_TOKEN``（这次运行的短期令牌）认定。令牌不写进任何输出；日志只写 stderr。

Solo 会话（用户本人的 AI）用 ``--session <会话 id>`` 起：地址和令牌每次调用从节点写的状态文件
``<operator 根>/state/team/solo/<会话 id>.json``（``{url, token}``）读，令牌轮换、吊销都不用重起引擎；
可用的工具由控制面按令牌身份决定，工具多带一个 ``space`` 参数。

``attachment_upload`` / ``employee_avatar`` / ``skill_import`` 的 ``path``、``project_file_upload`` 的 ``local_path`` 与
``attachment_download`` / ``project_file_download`` 的落盘在这里做（相对工作目录），
免得文件内容经模型上下文来回搬。Solo 会话的 ``repo_checkout`` 也在这里做：控制面只认出已登记的仓库并回 ``checkout``，
``git clone`` 在会话工作目录里跑（awb:// 与 ssh:// 项目的 agent 都在节点工作区里，凭据用引擎进程自己的环境）。
"""

from __future__ import annotations

import atexit
import base64
import hashlib
import http.client
import json
import mimetypes
import os
import re
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import urllib.error
import urllib.request
import uuid
import zipfile

DESKTOP_TOOL = next((tool for tool in ("host", "browser") if f"--desktop-{tool}" in sys.argv[1:]), None)
SERVER_NAME = f"beatrice_{DESKTOP_TOOL}" if DESKTOP_TOOL else "beatrice_team"
SERVER_VERSION = "1.0.0"
DEFAULT_PROTOCOL = "2025-06-18"
TIMEOUT_SEC = 590 if DESKTOP_TOOL else 120
GIT_TIMEOUT_SEC = 600
MAX_FILE_BYTES = 20 * 1024 * 1024
MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
MAX_PROJECT_FILE_BYTES = 512 * 1024 * 1024
MAX_SKILL_ARCHIVE_BYTES = 16 * 1024 * 1024
CATEGORIES = ["issue", "view", "comment", "project", "workflow", "label", "property", "space", "employee", "skill",
              "squad", "autopilot", "wakeup", "attachment", "chat", "repo", "goal", "template", "mcp", "user"]

LIST_TOOLS_DESC = (
    "Discover Beatrice team tools (issues, comments, projects, workflows, labels, properties, team space, digital employees, "
    "attachments, repositories, team templates ...). Without category: every category with its tool count. With category: that "
    "category's tools with name, description and input_schema. Then run one with call_tool({name, args})."
)
CALL_TOOL_DESC = (
    "Run one Beatrice team tool by name (get names from list_tools). Your identity comes from this run or session, "
    "never from args. Errors return {ok:false, code, error, data}: INVALID_ARGS carries the tool's schema, UNKNOWN_TOOL carries "
    "the available names, REPLY_PARENT_REQUIRED tells you which comment to reply under; fix the arguments and retry."
)
# Solo 会话：回复里提到的任务 / 项目 / 目标写成引用链接，桌面渲染成可点的卡片（数字员工照 Multica 只在任务运行的提示词里学这个写法）
SOLO = "--session" in sys.argv[:-1]
if SOLO:
    LIST_TOOLS_DESC += (
        " Use this for Beatrice team-space requests from Solo conversations. To assign a new task to an existing "
        " digital employee, use the space category for space_list, employee for employee_list, and issue for issue_create."
        " In a personal IM private chat, set issue_create.notify_in_im when the user asks to get the outcome there."
        ' In a personal IM private chat, "tell me here when DEMO-42 enters review" (进待验收时在这里告诉我) '
        ' is a conversation wakeup. Discover solo_im_reminder_create under wakeup and pass space, condition and text.'
        ' Use condition.next_transition=true for the next entry and expires_in_seconds for a relative deadline.'
        ' The server watches task changes. Polling is for explicitly requested periodic checks.'
        ' Use issue_wakeup_create only when the user explicitly asks to start a digital employee on the task.'
        ' A task’s assignee is not the recipient of a personal reminder.'
        " A team space owner can grant or revoke standing full employee workspace access for an administrator "
        "with the space category's space_member_employee_full_access_set tool."
    )
    CALL_TOOL_DESC += (
        " When your reply to the user names a team issue, project or goal, write it as a link so it shows as a clickable "
        "card: [DEMO-5](mention://issue/<issue id>), [Project name](mention://project/<project id>) or "
        "[Goal title](mention://goal/<goal id>), using the id from tool results. The card already shows the identifier "
        "and title, so do not write the title again next to the link. These links notify nobody."
    )

else:
    LIST_TOOLS_DESC += (
        ' A project-bound run can access its assigned project. In a team conversation, category "chat" includes chat_wakeup_create and related tools. '
        "Use them to return to the same conversation after a deadline, an observed condition, or a check. "
        "The employee's shared HOME is writable in every run. Files written there, including tools in ~/bin, "
        "are available to later runs of the same employee. Keep private chat material and credentials in their "
        "isolated locations."
    )

TOOLS = [
    {
        "name": "list_tools",
        "description": LIST_TOOLS_DESC,
        "inputSchema": {
            "type": "object",
            "properties": {"category": {"type": "string", "enum": CATEGORIES,
                                        "description": "Tool category; omit for the overview"}},
            "additionalProperties": False,
        },
    },
    {
        "name": "call_tool",
        "description": CALL_TOOL_DESC,
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Tool name from list_tools, e.g. issue_get"},
                "args": {"type": "object", "description": "Tool arguments as a JSON object (not a string); "
                                                          "pass {} to get the schema back if unsure"},
            },
            "required": ["name"],
            "additionalProperties": False,
        },
    },
]

_out_lock = threading.Lock()
_calls: list[threading.Thread] = []


def log(message: str) -> None:
    print(f"[{SERVER_NAME}] {message}", file=sys.stderr, flush=True)


def send(message: dict) -> None:
    line = json.dumps(message, ensure_ascii=False, separators=(",", ":"))
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


class ToolError(Exception):
    def __init__(self, message: str, code: str, data=None, *, retryable: bool = False) -> None:
        super().__init__(message)
        self.retryable = retryable
        self.code = code
        self.data = data


def session_credentials() -> tuple[str, str]:
    """``--session <id>``：从状态文件读节点回环地址和会话令牌；没有文件 = 这个会话没开团队工具。"""
    if not SOLO:
        return os.environ.get("BEATRICE_TEAM_URL", ""), os.environ.get("BEATRICE_TEAM_TOKEN", "")
    session_id = sys.argv[sys.argv.index("--session") + 1]
    home = os.environ.get("HOME") or os.path.expanduser("~")
    path = os.path.join(os.path.dirname(os.path.abspath(home)), "state", "team", "solo", f"{session_id}.json")
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return "", ""
    return str(data.get("url") or ""), str(data.get("token") or "")


def post(path: str, body: dict, *, receive=None, timeout=TIMEOUT_SEC):
    base, token = session_credentials()
    base = base.rstrip("/")
    if not base or not token:
        raise ToolError("team tools are not configured for this session", "UNAVAILABLE")
    request = urllib.request.Request(
        f"{base}/{path}", data=json.dumps({**body, "token": token}).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    return request_result(request, receive=receive, timeout=timeout)


def request_result(request, *, receive=None, timeout=TIMEOUT_SEC):
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            if receive is not None:
                return receive(response)
            try:
                payload = json.loads(response.read().decode("utf-8"))
            except (UnicodeError, ValueError):
                raise ToolError("invalid response from Beatrice", "INVALID_RESPONSE", retryable=True) from None
    except urllib.error.HTTPError as error:
        try:
            payload = json.loads(error.read().decode("utf-8") or "{}")
        except ValueError:
            payload = {}
        detail = payload.get("detail") if isinstance(payload.get("detail"), dict) else payload
        raise ToolError(str(detail.get("error") or f"HTTP {error.code}"), str(detail.get("code") or "ERROR"),
                        detail.get("data"), retryable=error.code in (408, 500, 502, 503, 504)) from None
    except (TimeoutError, http.client.IncompleteRead):
        raise ToolError(f"no answer from Beatrice within {timeout}s", "TIMEOUT", retryable=True) from None
    except (urllib.error.URLError, OSError) as error:
        reason = getattr(error, "reason", error)
        if "timed out" in str(reason):
            raise ToolError(f"no answer from Beatrice within {timeout}s", "TIMEOUT", retryable=True) from None
        raise ToolError(f"cannot reach Beatrice: {reason}", "UNAVAILABLE", retryable=True) from None
    if not isinstance(payload, dict) or "result" not in payload:
        raise ToolError(str(payload.get("error") if isinstance(payload, dict) else "bad response"),
                        str(payload.get("code") if isinstance(payload, dict) else "ERROR"),
                        payload.get("data") if isinstance(payload, dict) else None)
    return payload["result"]



def upload_attachment(args: dict, *, ignore_missing: bool = False):
    if any(k not in {"path", "filename", "content_type", "issue_id", "space"} or not isinstance(v, str)
           for k, v in args.items()):
        raise ToolError("use path with optional filename, content_type, issue_id or space", "INVALID_ARGS")
    path = args["path"]
    filename = args.get("filename") or os.path.basename(path)
    metadata = {k: args[k] for k in ("issue_id", "space") if k in args}
    metadata["filename"] = filename
    content_type = args.get("content_type") or mimetypes.guess_type(filename)[0] or "application/octet-stream"
    if not content_type.isascii() or not content_type.isprintable() or len(content_type) > 256:
        raise ToolError("invalid content_type", "INVALID_ARGS")
    return upload_file(path, "attachments", "POST", MAX_ATTACHMENT_BYTES, content_type,
                       "X-Team-Attachment", metadata, ignore_missing=ignore_missing)


def upload_project_file(args: dict):
    if (not all(isinstance(args.get(k), str) and args[k] for k in ("local_path", "resource_id", "path"))
            or any(k not in {"local_path", "resource_id", "path", "space"} or not isinstance(v, str)
                   for k, v in args.items())):
        raise ToolError("use local_path, resource_id, and path, with optional space", "INVALID_ARGS")
    metadata = {k: v for k, v in args.items() if k != "local_path"}
    return upload_file(args["local_path"], "project-files", "PUT", MAX_PROJECT_FILE_BYTES,
                       "application/octet-stream", "X-Team-Project-File", metadata)


def solo_workspace_path(value: str) -> str:
    if not isinstance(value, str) or not value or "\0" in value:
        raise ToolError("provide a path within the current Solo workspace", "INVALID_ARGS")
    root = os.path.realpath(os.getcwd())
    path = os.path.realpath(value)
    try:
        inside = os.path.commonpath((root, path)) == root
    except ValueError:
        inside = False
    if not inside:
        raise ToolError("path must stay within the current Solo workspace", "INVALID_ARGS")
    return path


def upload_employee_file(args: dict):
    path = solo_workspace_path(args.get("local_path"))
    metadata = {**args, "local_path": os.path.basename(path)}
    if len(json.dumps(metadata, ensure_ascii=True, separators=(",", ":"))) > 8192:
        raise ToolError("employee upload metadata is too long", "INVALID_ARGS")
    return upload_file(path, "employee-files", "PUT", MAX_PROJECT_FILE_BYTES,
                       "application/octet-stream", "X-Team-Employee-File", metadata)


def upload_skill_archive(args: dict):
    if any(k not in {"path", "filename", "on_conflict", "space", "folder_id"} or not isinstance(v, str)
           for k, v in args.items()):
        raise ToolError("use path with optional filename, on_conflict, space or folder_id", "INVALID_ARGS")
    path = args["path"]
    metadata = {k: v for k, v in args.items() if k != "path"}
    metadata.setdefault("filename", os.path.basename(path))
    return upload_file(path, "skill-archives", "POST", MAX_SKILL_ARCHIVE_BYTES,
                       "application/octet-stream", "X-Team-Skill-Archive", metadata)


def upload_file(path: str, endpoint: str, method: str, limit: int, content_type: str,
                metadata_header: str, metadata: dict, *, ignore_missing: bool = False):
    base, token = session_credentials()
    if not base or not token:
        raise ToolError("team tools are not configured for this session", "UNAVAILABLE")
    try:
        stream = os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), "rb")
    except OSError as error:
        if ignore_missing:
            return None
        raise ToolError(f"cannot read {path}: {error.strerror or error}", "INVALID_ARGS") from None
    with stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ToolError(f"not a regular file: {path}", "INVALID_ARGS")
        if info.st_size > limit:
            raise ToolError(f"file exceeds {limit // (1024 ** 2)} MiB", "TOO_LARGE")

        def chunks():
            remaining = info.st_size
            while remaining:
                data = stream.read(min(remaining, 64 * 1024))
                if not data:
                    raise ToolError(f"file was truncated during upload: {path}", "INVALID_ARGS")
                remaining -= len(data)
                yield data

        request = urllib.request.Request(
            f"{base.rstrip('/')}/{endpoint}", data=chunks(), method=method,
            headers={"Content-Length": str(info.st_size), "Content-Type": content_type, "X-Team-Token": token,
                     metadata_header: json.dumps(metadata, ensure_ascii=True, separators=(",", ":"))},
        )
        return request_result(request, timeout=300)


def prepare_upload(args: dict) -> dict:
    path = args.get("path")
    if not path:
        return args
    full = os.path.abspath(path)
    try:
        size = os.path.getsize(full)
        if size > MAX_FILE_BYTES:
            raise ToolError(f"file is larger than {MAX_FILE_BYTES // (1024 * 1024)} MiB", "TOO_LARGE")
        with open(full, "rb") as fh:
            data = fh.read()
    except OSError as error:
        raise ToolError(f"cannot read {path}: {error.strerror or error}", "INVALID_ARGS") from None
    out = {k: v for k, v in args.items() if k != "path"}
    out["content_base64"] = base64.b64encode(data).decode("ascii")
    out.setdefault("filename", os.path.basename(full))
    return out


#: 正文里的本地图（``![名](相对路径)``）：工作目录里能读到的先传成附件，换成 ``attachment://``；其余原样
#: 按工具名取要处理的正文字段
BODY_FIELDS = {"issue_comment_add": "content", "issue_create": "description", "issue_update": "description"}
LOCAL_IMAGE = re.compile(r"!\[([^\]\n]*)\]\(([^)\s]+)\)")
SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}


def inline_local_images(text: str, space: str | None = None) -> str:
    """``space``：外层工具调用指定的团队空间。Solo 用户在多个空间里时，附件必须传到同一个空间，
    否则上传因为不知道放哪个空间而失败。能读到的本地图上传失败直接报错，不留下别人打不开的本地路径。"""
    def swap(match) -> str:
        alt, src = match.group(1), match.group(2)
        ctype = IMAGE_TYPES.get(os.path.splitext(src)[1].lower())
        if SCHEME.match(src) or ctype is None:
            return match.group(0)
        upload = {"path": src, "content_type": ctype}
        if space:
            upload["space"] = space
        try:
            blob = upload_attachment(upload, ignore_missing=True)
        except ToolError as error:
            raise ToolError(f"uploading local image {src} failed: {error}", error.code) from error
        if blob is None:
            return match.group(0)
        if not blob.get("blob_id"):
            raise ToolError(f"uploading local image {src} returned no attachment id", "UPLOAD_FAILED")
        return f"![{alt}](attachment://{blob['blob_id']})"

    return LOCAL_IMAGE.sub(swap, text)


_attachment_parts: set[str] = set()
_attachment_parts_lock = threading.Lock()
_attachment_shutdown = False


def cleanup_attachment_parts() -> None:
    global _attachment_shutdown
    with _attachment_parts_lock:
        _attachment_shutdown = True
        for part in tuple(_attachment_parts):
            try:
                os.unlink(part)
            except OSError:
                pass


def attachment_local_name(directory: str, filename: str) -> str:
    limit = os.pathconf(directory, "PC_NAME_MAX") if hasattr(os, "pathconf") else 255
    raw = os.fsencode(filename)
    if limit < 1 or len(raw) <= limit:
        return filename
    stem, extension = os.path.splitext(filename)
    digest = hashlib.sha256(raw).hexdigest()[:12]
    suffix = f"-{digest}"
    if len(os.fsencode(extension)) <= 16:
        suffix += extension
    room = limit - len(os.fsencode(suffix))
    if room < 1:
        return digest[:limit]
    while len(os.fsencode(stem)) > room:
        stem = stem[:-1]
    return stem + suffix


def save_file_stream(args: dict, response, metadata_header: str):
    try:
        meta = json.loads(response.headers[metadata_header])
        archive = metadata_header == "X-Team-Project-File" and meta.get("archive") is True
        length = response.headers.get("Content-Length")
        size = int(length) if length is not None else None
        filename = os.path.basename(meta["filename"]) or meta.get("blob_id", "")
        if (filename in ("", ".", "..") or (size is None and not archive) or
                (size is not None and size < 0) or meta["size_bytes"] != size):
            raise ValueError("invalid attachment file metadata")
    except (KeyError, TypeError, ValueError) as error:
        raise ToolError("invalid file download response", "DOWNLOAD_FAILED") from error
    directory = os.path.abspath(args.get("output_dir") or ".")
    target = os.path.join(directory, filename)
    temporary = None
    try:
        os.makedirs(directory, exist_ok=True)
        target = os.path.join(directory, attachment_local_name(directory, filename))
        with _attachment_parts_lock:
            if _attachment_shutdown:
                raise ToolError("attachment download cancelled", "DOWNLOAD_FAILED")
            output = tempfile.NamedTemporaryFile(dir=directory, prefix=".attachment-", delete=False)
            temporary = output.name
            _attachment_parts.add(temporary)
        expected_hash = meta.get("sha256")
        digest = hashlib.sha256() if expected_hash else None
        limit = size if size is not None else 4 * 1024**3
        with output:
            received = 0
            while chunk := response.read(256 * 1024):
                received += len(chunk)
                if received > limit:
                    raise ToolError("download exceeded its size limit", "DOWNLOAD_FAILED")
                if digest is not None:
                    digest.update(chunk)
                output.write(chunk)
        if size is not None and received != size:
            raise ToolError("download was incomplete", "DOWNLOAD_FAILED")
        if archive and not zipfile.is_zipfile(temporary):
            raise ToolError("ZIP download was incomplete", "DOWNLOAD_FAILED")
        if digest is not None and digest.hexdigest() != expected_hash:
            raise ToolError("download checksum does not match", "DOWNLOAD_FAILED")
        with _attachment_parts_lock:
            if _attachment_shutdown:
                raise ToolError("attachment download cancelled", "DOWNLOAD_FAILED")
            os.replace(temporary, target)
            _attachment_parts.discard(temporary)
            temporary = None
    except OSError as error:
        raise ToolError(f"cannot save to {target}: {error.strerror or error}", "DOWNLOAD_FAILED") from None
    finally:
        if temporary is not None:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass
            finally:
                with _attachment_parts_lock:
                    _attachment_parts.discard(temporary)
    return {**meta, "size_bytes": received, "path": target}


def git(*argv: str, cwd: str | None = None) -> None:
    try:
        done = subprocess.run(["git", *argv], cwd=cwd, capture_output=True, text=True, timeout=GIT_TIMEOUT_SEC,
                              env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ToolError(f"git {argv[0]} failed: {error}", "INTERNAL") from None
    if done.returncode:
        raise ToolError(f"git {argv[0]} failed: {(done.stderr or done.stdout).strip()[-500:]}", "INTERNAL")


def run_checkout(args: dict, result):
    """``repo_checkout`` 的 Solo 一支：在工作目录里 clone（已有同名 git 目录就 fetch），再切到 ref。"""
    spec = result.get("checkout") if isinstance(result, dict) else None
    if not spec:
        return result
    url, ref = str(spec["url"]), str(spec.get("ref") or "")
    if url.startswith("-") or ref.startswith("-"):
        raise ToolError("invalid repository url or ref", "INVALID_ARGS")
    name = os.path.basename(str(args.get("dir") or "").rstrip("/")) or os.path.basename(url.rstrip("/")).removesuffix(".git")
    if not name or name in (".", ".."):
        raise ToolError("cannot derive a directory name; pass dir", "INVALID_ARGS")
    target = os.path.abspath(name)
    if os.path.isdir(os.path.join(target, ".git")):
        git("fetch", "--all", "--prune", cwd=target)
    elif os.path.exists(target) and os.listdir(target):
        raise ToolError(f"{target} exists and is not a git checkout; pass another dir", "INVALID_ARGS")
    else:
        git("clone", "--", url, target)
    if ref:
        git("checkout", ref, "--", cwd=target)
    return {**{k: v for k, v in result.items() if k != "checkout"}, "path": target}


def text_result(value, is_error: bool = False) -> dict:
    result = {"content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False)}]}
    if is_error:
        result["isError"] = True
    return result


def list_tools(arguments: dict) -> dict:
    category = arguments.get("category")
    result = post("tools/list", {"category": category} if category else {})
    if category:
        names = {tool.get("name") for tool in result.get("tools", [])}
        if "node_usage_get" in names:
            result["rules"] = {"node-usage": "Human node leaders only, checked on every call. Read-only current budget windows or this node's historical usage. Windows follow the administrator schedule (normally 5h, final daily window 4h); the history date filter does not change current budgets. History includes daily token totals by engine and model. Token totals include cache read/write and are not a bill. Never expose conversations, reset budgets, or assume employee ownership grants leader access."}
        if "employee_subscription_usage" in names:
            result.setdefault("rules", {})["employee-subscription-usage"] = (
                "Only signed-in people who manage the target employee can read its node's shared provider windows. "
                "Use this for Claude Code and Codex subscription quota, not for personal token budgets or run history. "
                "Unavailable windows do not imply zero usage."
            )
        if "channel_send_to_groups" in names:
            result.setdefault("rules", {})["group-delivery"] = (
                "Send only the final text intended for the user-selected recipients. One call fans out to all selected "
                "groups. Report failed or unconfirmed destinations individually; do not send another copy after a timeout."
            )
        if "chat_thread" in names:
            result.setdefault("rules", {})["chat-attachments"] = (
                "Use a chat message's attachments list to find images and call attachment_download to read them. "
                "For imported chat-app messages, recent group attachments come first and are marked with their blob IDs. "
                "Then come the quoted images, in [引用图片] marker order, followed by the current message's attachments."
            )
        if "attachment_upload" in names:
            result.setdefault("rules", {})["attachment-markdown"] = (
                "Paste attachment_upload's markdown into the task description. "
                "Bind a newly uploaded file with its blob_id in attachment_ids of the same write, "
                "unless you attached it directly to that task during upload. "
                "For an existing attachment, use its blob_id in attachment:// URLs. "
                "Use ![label](attachment://<blob_id>) for images and [label](attachment://<blob_id>) for other files."
                " Task description saves reject unavailable attachments and image syntax on non-images."
            )
        if "employee_workspace_list" in names:
            result.setdefault("rules", {})["employee-files"] = (
                "In Solo, use employee_workspace_list to find the employee's workspaces and registered SSH hosts. "
                "Select area=home for shared HOME when shared_home=true, area=workspace with a workspace name, "
                "or area=ssh with a registered host ID and an absolute remote path. "
                "Transfers use files inside your current Solo workspace. Your own existing worksite permissions apply."
            )
        if "skill_folder_list" in names:
            result.setdefault("rules", {})["skill-folders"] = (
                "Use skill_folder_list to find folder IDs. Folders only organize the team's catalog. "
                "Owners and admins can manage folders; only empty folders can be deleted. "
                "Skill creators and owners/admins can move skills. "
                "Creating or importing may specify folder_id; overwriting an import keeps the current folder."
            )
        if "issue_status_list" in names:
            result.setdefault("rules", {})["issue-status-catalog"] = (
                "Use issue_status_list and issue_status_get to read the team space's catalog. "
                "Creation, updates, and archiving require the same owner or admin role as Team settings. "
                "Use a status key or ID when names are ambiguous, and pass an empty icon to restore its category default. "
                "Before archiving a custom status, move any issues off it and remove it from named workflows. "
                "Use issue_status to move an issue to a different status."
            )
        return {"ok": True, **result, "hint": "Run one with call_tool({name, args})"}
    return {"ok": True, **result, "hint": "Use list_tools({category}) to see a category's tools"}


def call_tool(arguments: dict):
    name = str(arguments.get("name") or "")
    args = arguments.get("args")
    if isinstance(args, str):  # 个别 MCP 客户端会把对象 stringify
        try:
            args = json.loads(args)
        except ValueError:
            raise ToolError("args must be a JSON object", "INVALID_ARGS") from None
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise ToolError("args must be a JSON object", "INVALID_ARGS")
    if name == "employee_file_upload":
        return upload_employee_file(args)
    if name == "employee_file_download":
        local = {**args, "output_dir": solo_workspace_path(args.get("output_dir", "."))}
        return post("tool", {"name": name, "args": args}, timeout=300,
                    receive=lambda response: save_file_stream(local, response, "X-Team-Employee-File"))
    if name == "project_file_upload" and args.get("local_path"):
        return upload_project_file(args)
    if name == "attachment_upload" and args.get("path"):
        return upload_attachment(args)
    if name == "skill_import" and args.get("path"):
        return upload_skill_archive(args)
    if name == "employee_avatar":
        args = prepare_upload(args)
        args.pop("filename", None)  # 头像不收文件名
    body_field = BODY_FIELDS.get(name)
    if body_field and isinstance(args.get(body_field), str):
        args = {**args, body_field: inline_local_images(args[body_field], args.get("space"))}
    if name in ("attachment_download", "project_file_download"):
        header = "X-Team-Attachment" if name == "attachment_download" else "X-Team-Project-File"
        return post("tool", {"name": name, "args": args}, timeout=300,
                    receive=lambda response: save_file_stream(args, response, header))
    if name == "issue_comment_add":
        # Keep expanded attachment IDs and the key identical across the bounded replay.
        args.setdefault("request_id", uuid.uuid4().hex)
        body = {"name": name, "args": args}
        for attempt in range(2):
            try:
                result = post("tool", body)
                return {**result, "request_id": args["request_id"]}
            except ToolError as error:
                if not error.retryable:
                    raise
                if attempt:
                    raise ToolError(str(error), error.code, {
                        "request_id": args["request_id"], "issue_id": args.get("issue_id"),
                        "retry_args": args, "receipt_tool": "issue_comment_receipt",
                    }) from None
    result = post("tool", {"name": name, "args": args})
    if name == "repo_checkout":
        result = run_checkout(args, result)
    return result


def handle_call(msg_id, params: dict) -> None:
    name = params.get("name")
    arguments = params.get("arguments") or {}
    try:
        if name == "list_tools":
            result = text_result(list_tools(arguments))
        elif name == "call_tool":
            result = text_result(call_tool(arguments))
        else:
            send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32602, "message": f"unknown tool: {name}"}})
            return
    except ToolError as error:
        body = {"ok": False, "code": error.code, "error": str(error)}
        if error.data is not None:
            body["data"] = error.data
        result = text_result(body, is_error=True)
    except Exception as error:  # noqa: BLE001 - 一次调用出错不能拖垮整个 server
        log(f"tool call failed: {type(error).__name__}")
        result = text_result({"ok": False, "code": "INTERNAL", "error": str(error)}, is_error=True)
    send({"jsonrpc": "2.0", "id": msg_id, "result": result})


def save_browser_screenshot(result: dict) -> None:
    """Save the screenshot in the employee's temporary directory for attachment_upload."""
    suffixes = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}
    for block in result.get("content", []):
        if not isinstance(block, dict) or block.get("type") != "image":
            continue
        mime_type = block.get("mimeType")
        suffix = suffixes.get(mime_type) if isinstance(mime_type, str) else None
        encoded = block.get("data")
        if not suffix or not isinstance(encoded, str) or len(encoded) > 200_000:
            break
        try:
            image = base64.b64decode(encoded, validate=True)
        except ValueError:
            break
        if not image:
            break
        with tempfile.NamedTemporaryFile(prefix="browser-screenshot-", suffix=suffix, delete=False) as out:
            out.write(image)
        result["content"].append({"type": "text", "text": f"截图文件：{out.name}"})
        return
    raise ToolError("浏览器没有返回可保存的截图。请重新截图。", "BROWSER_SCREENSHOT_INVALID")


def handle_desktop_tool(msg_id, method: str, params: dict) -> None:
    try:
        result = post("desktop-host", {"tool": DESKTOP_TOOL, "method": method, "params": params})
        if DESKTOP_TOOL == "browser" and method == "tools/call" and not result.get("isError"):
            arguments = params.get("arguments", {})
            args = arguments.get("args")
            # The browser's JSON argument accepts either an object or encoded JSON.
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except ValueError:
                    args = None
            if (params.get("name") == "call_tool" and arguments.get("name") == "browser"
                    and isinstance(args, dict) and args.get("action") == "screenshot"):
                try:
                    save_browser_screenshot(result)
                except OSError:
                    raise ToolError("截图无法写入本次运行的临时目录，请重试。", "BROWSER_SCREENSHOT_SAVE_FAILED") from None
    except ToolError as error:
        if method == "tools/list":
            send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32000, "message": str(error)}})
            return
        result = text_result({"code": error.code, "error": str(error)}, is_error=True)
    send({"jsonrpc": "2.0", "id": msg_id, "result": result})


def handle(message: dict) -> None:
    method = message.get("method")
    msg_id = message.get("id")
    params = message.get("params") or {}
    if msg_id is None:  # 通知（notifications/initialized、cancelled ……）不回
        return
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": msg_id, "result": {
            "protocolVersion": params.get("protocolVersion") or DEFAULT_PROTOCOL,
            "capabilities": {"tools": {}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
        }})
    elif method == "ping":
        send({"jsonrpc": "2.0", "id": msg_id, "result": {}})
    elif DESKTOP_TOOL and method in ("tools/list", "tools/call"):
        worker = threading.Thread(target=handle_desktop_tool, args=(msg_id, method, params), daemon=True)
        _calls.append(worker)
        worker.start()
    elif method == "tools/list":
        send({"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}})
    elif method == "tools/call":
        worker = threading.Thread(target=handle_call, args=(msg_id, params), daemon=True)
        _calls.append(worker)
        worker.start()
    else:
        send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"method not found: {method}"}})


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            send({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}})
            continue
        if isinstance(message, dict):
            handle(message)
    for worker in _calls:  # stdin 关了也把在途的调用答完
        worker.join(TIMEOUT_SEC + 5)


def terminate(signum, _frame) -> None:
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    atexit.register(cleanup_attachment_parts)
    signal.signal(signal.SIGTERM, terminate)
    main()
