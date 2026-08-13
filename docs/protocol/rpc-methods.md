# RPC methods (MVP Phase 1)

`POST /rpc`  
Body: `{ "method": "<name>", "params": { ... } }`  
Auth: `Authorization: Bearer <access_token|admin_token>`  
Success: `{ "result": ... }`  
Error: `{ "error": "...", "code": "..." }` (HTTP 4xx)

## Auth levels

| Level | Who |
|---|---|
| operator | Access Token issued by `awbctl token issue` |
| admin | Server `admin_token` |

## Methods

| method | auth | params | result |
|---|---|---|---|
| `whoami` | operator / admin | — | identity object |
| `workspace_list` | operator | — | `{ workspaces: [...] }` |
| `workspace_create` | operator | `name` | workspace object |
| `workspace_get` | operator | `name` or `id` | workspace object |
| `fs_list` | operator | `workspace`, `path?` | `{ path, entries[] }` |
| `fs_read` | operator | `workspace`, `path` | `{ path, size, encoding, content }` |
| `fs_write` | operator | `workspace`, `path`, `content` | `{ path, size, written }` |
| `fs_write_bytes` | operator | `workspace`, `path`, `content_base64` | `{ path, size, written }` (max 50MiB) |
| `fs_mkdir` | operator | `workspace`, `path` | `{ path, created }` |
| `fs_rename` | operator | `workspace`, `from_path`, `to_path` | `{ path, type, size, mtime, renamed }` |
| `fs_delete` | operator | `workspace`, `path` | `{ path, deleted }` |
| `admin_operator_list` | admin | — | `{ operators: [...] }` |
| `session_list` | operator | — | `{ sessions: [...] }` |
| `session_create` | operator | `workspace`, `title?`, `engine?` | session object |
| `session_get` | operator | `session_id` | session object |
| `turn_start` | operator | `session_id`, `message` | `{ turn_id, session_id, status }` |
| `turn_get` | operator | `turn_id` | turn object |
| `turn_interrupt` | operator | `turn_id` | `{ interrupt_signaled }` |
| `approval_resolve` | operator | `approval_id`, `decision` (`approve`\|`deny`) | approval object |
| `model_list` | operator | — | `{ models[], default_model, source, permission_modes[], effort_levels[] }` |
| `agent_capabilities` | operator | `agent?` (default `claude-code`) | Claude-shaped capabilities for desktop selectors |

### Runtime

- Env `AWB_ENGINE=demo|claude|auto`（默认 `auto`：有 `claude` CLI 用真引擎，否则 demo）
- Demo 指令：`WRITE path <<<\n...\n>>>`；`APPROVE tool=X detail=...`

## Path rules

- All `path` values are **relative** to the workspace directory
- `..`, absolute paths, drive letters, UNC → `fs_path_invalid` / `fs_path_escape`
- Default scope: **workspace** under the operator’s Personal Root
- Operators cannot address another operator’s root

## HTTP helpers

| path | notes |
|---|---|
| `GET /health` | no auth |
| `GET /whoami` | same as RPC whoami |
| `POST /fs/upload` | multipart: `workspace`, `path`, `file` → write binary into workspace (max 100MiB) |
| `GET /fs/download` | authenticated query: `workspace`, `path` → streamed binary file with `Content-Length` and attachment filename |
