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
| `admin_stats` | admin | — | dashboard counters |
| `admin_operator_list` | admin | — | `{ operators: [...] }`（含 token/workspace/session 计数） |
| `admin_operator_create` | admin | `name`, `display_name?`, `create_default_workspace?` | operator + optional default workspace |
| `admin_operator_get` | admin | `name` \| `id` | 详情（tokens/workspaces/sessions） |
| `admin_operator_update` | admin | `name`, `display_name` | 更新显示名 |
| `admin_operator_set_active` | admin | `name`, `active` | 启用/停用 |
| `admin_token_list` | admin | `operator?` | token 元数据（无明文） |
| `admin_token_issue` | admin | `operator`, `label?`, `server_url?`, `with_claim?`, `claim_ttl_hours?` | plaintext **一次** + `client_profile` + optional `claim` |
| `admin_token_revoke` | admin | `token_id` | `{ revoked: true }` |
| `admin_token_revoke_all` | admin | `operator` | `{ revoked: n }` |
| `admin_token_rotate` | admin | `operator`, `server_url?`, `with_claim?` | 吊销全部旧 token + 新连接包（明文一次） |
| `admin_operator_usage` | admin | `operator`, `days?` | 按人模型用量 totals + daily 趋势 + recent turns |
| `admin_public_base_url` | admin | — | 默认写入连接包的 `public_base_url` |
| `admin_workspace_list` | admin | `operator?` | 跨人 workspace |
| `admin_workspace_create` | admin | `operator`, `name` | 代建 workspace |
| `admin_session_list` | admin | `operator?` | 跨人 session |
| `admin_claim_list` | admin | `operator?` | 领取码元数据 |
| `admin_claim_revoke` | admin | `claim_id` | 作废未领取码 |
| `admin_audit_list` | admin | `limit?`, `offset?`, `action?`, `actor?` | 审计事件 |
| `admin_tmux_list` | admin | — | tmux AWB sessions |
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
| `GET /admin/` | Admin SPA（React 构建产物） |
| `GET /admin/processes` | admin：进程列表 |
| `POST /admin/reap` | admin：强制回收登记进程 |
| `GET /claim/{code}` | 公开领取页（HTML） |
| `POST /claim/{code}/redeem` | 一次性 redeem → `{ client_profile }` |
