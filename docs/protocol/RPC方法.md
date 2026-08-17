# RPC methods

`POST /rpc`  
Body: `{ "method": "<name>", "params": { ... } }`  
Auth: `Authorization: Bearer <access_token|admin_token>`  
Success: `{ "result": ... }`  
Error: `{ "error": "...", "code": "..." }` (HTTP 4xx)

以 `server/awb_server/rpc.py` 注册表为准；本表为运维/联调索引。

## Auth levels

| Level | Who |
|---|---|
| operator | Access Token（连接包 / `awbctl token issue`） |
| admin | Server `admin_token` |

## Operator methods

| method | params | result / notes |
|---|---|---|
| `whoami` | — | identity |
| `workspace_list` | — | `{ workspaces: [...] }` |
| `workspace_create` | `name` | workspace |
| `workspace_delete` | `name` \| `id` | 只删 `learn-*` 蒸馏临时工作区 |
| `workspace_get` | `name` \| `id` | workspace |
| `review_evidence` | `workspace`, `cwd?` | AWB `/review` 第一眼 git 证据（status+diff，脱敏） |
| `workspace_exec` | `workspace`, `cmd`, `cwd?` | 一次性 shell，给桌面 `/cmd`。cwd 相对工作区。隔离同 `/term`（不带 Claude/网关密钥）。30s / 64KB |
| `fs_list` | `workspace`, `path?` | `{ path, entries[] }` |
| `fs_read` | `workspace`, `path` | 文本读 |
| `fs_write` | `workspace`, `path`, `content` | 写入；隔离主机 chown operator |
| `fs_write_bytes` | `workspace`, `path`, `content_base64` | 二进制（max 50MiB） |
| `fs_mkdir` | `workspace`, `path` | 建目录 |
| `fs_rename` | `workspace`, `from_path`, `to_path` | 重命名/移动 |
| `fs_delete` | `workspace`, `path` | 删除 |
| `fs_extract_archive` | `workspace`, `path`, `dest?` … | 解压 **zip**（防 zip-slip）；文件夹上传管道 |
| `skill_list` | `workspace?`, `scopes?` (`user`\|`project`[]) | **默认个人技能**：扫 operator `$HOME/.claude/{skills,commands}`（+ `~/.agents/skills`）。有 `workspace` 时默认再叠 project。结果 `scope`: `user`\|`project`；同名 project 覆盖 user。`default_scope=user` |
| `skill_install` | `skill_md`, `name?`, `scope?`=`user`, `workspace?`, `overwrite?` | **默认装到个人** `$HOME/.claude/skills/<name>/SKILL.md`；`scope=project` 时写工作区并要求 `workspace` |
| `skill_install_package` | `archive_base64`, `name?`, `overwrite?` | zip 整包装到个人 `$HOME/.claude/skills/<name>/`（需 SKILL.md） |
| `skill_uninstall` | `name` | 删除个人 skill 目录（`.claude/skills` + `.agents/skills`） |
| `skill_read` | `path`, `strip_frontmatter?` | 读个人 HOME 下 skill/command 文件 |
| `skill_list_files` | `path` | 列个人 skill 目录一层 |
| `skill_write` | `path`, `content` | 覆盖已存在的个人 skill 文件 |
| `plugin_list` | — | **独立于 `skill_list`**。`plugins[]`：个人 `$HOME/.claude/plugins` 目录导入 + `installed_plugins.json` 账本。`commands[]`：已启用插件包内 `skills/`、`commands/` 导出，供 `/` 面板「插件」组。副作用：把已启用插件的 `SKILL.md` 链到 `$HOME/.claude/skills/<name>`，让 CLI / SDK 都能发现 `/name`；`skill_list` 仍过滤这些链接 |
| `plugin_install_package` | `archive_base64`, `name?`, `overwrite?` | zip 整包装到个人 `$HOME/.claude/plugins/<name>/`（需 plugin.json） |
| `plugin_uninstall` | `name` | 删除个人 Claude 插件目录 |
| `session_list` | — | `{ sessions: [...] }` |
| `session_create` | `workspace`, `title?`, `engine?` | session |
| `session_get` | `session_id` | session |
| `session_set_resume` | `session_id`, resume 相关 | 绑定/更新 resume |
| `session_compact` | `session_id` … | **LEGACY** TurnRuntime 压缩；不是产品圆环 |
| `turn_start` | `session_id`, `message` | **LEGACY** `{ turn_id, session_id, status }` |
| `turn_get` | `turn_id` | turn |
| `turn_interrupt` | `turn_id` | `{ interrupt_signaled }` |
| `approval_resolve` | `approval_id`, `decision` (`approve`\|`deny`) | approval |
| `model_list` | — | Server catalog：`models[]` / `default_model` / permission / effort |
| `agent_capabilities` | `agent?`（默认 `claude-code`） | 桌面选择器用 Claude-shaped capabilities |

产品桌面聊天主路径是 **cc-mgr WebSocket**（`/cc-mgr`），不是反复手调 `turn_start`；`turn_*` / `session_compact` 是 LEGACY TurnRuntime，只用于契约、demo 与辅助。

## Admin methods

| method | params | result / notes |
|---|---|---|
| `admin_stats` | — | 概览计数（含 `claims_open` 等） |
| `admin_operator_list` | — | operators + 计数 |
| `admin_operator_create` | `name`, `display_name?`, isolation 相关…, `workspace_quota_bytes?` | 建号 + 生成一次性初始密码（`initial_password` 只返回一次）+ Linux 可 auto provision；配额覆盖（0=不限）。不再默认签发连接包 |
| `admin_operator_get` | `name` \| `id` | 详情（tokens/workspaces/sessions…） |
| `admin_operator_update` | `name`, `display_name?`, `workspace_quota_bytes?` | 显示名 / 工作区配额覆盖（`null`=跟随全局，`0`=不限，>0=自定义 MB 数） |
| `admin_operator_set_active` | `name`, `active` | 启用/停用（停用 → token 401） |
| `admin_operator_provision` | `name`… | 补 OS 用户/目录树 |
| `admin_operator_doctor` | `name`… | 隔离健康检查 |
| `admin_operator_set_isolation` | `name`, `isolation_mode`, unix 字段… | 绑定隔离 |
| `admin_operator_suspend` / `resume` / `archive` | `name`… | 生命周期 |
| `admin_operator_reset_password` | `name` | **重置密码**：生成新密码（`password` 只返回一次）+ 吊销该账号全部 token（旧会话 401） |
| `admin_operator_delete` | `name` | **物理删除**（不可恢复）：停 runtime → 删全部 DB 行（usage/turns、sessions、workspaces、tokens、operators）→ 删 `personal_root` 磁盘树 → `userdel`。Web 端二次确认并提示后果 |
| `admin_operator_usage` | `operator`, `days?` | 用量 totals + daily + recent turns |
| `admin_token_list` | `operator?` | token 元数据 |
| `admin_token_issue` | `operator`, `label?`, `server_url?` | 签发（自动化/脚本用）；`client_profile` 存档可回看 |
| `admin_token_revoke` | `token_id` | 吊销 |
| `admin_token_revoke_all` | `operator` | 吊销该账号全部 |
| `admin_token_rotate` | `operator`, `server_url?` | 吊销全部 + 新 token pack |
| `admin_public_base_url` | — | 默认写入 token pack 的 base URL |
| `admin_workspace_list` | `operator?` | 跨人 workspace |
| `admin_workspace_create` | `operator`, `name` | 代建 |
| `admin_session_list` | `operator?` | 跨人 session |
| `admin_engine_auth_get` / `set` | … | 引擎认证模式 |
| `admin_claude_auth_update` / `sync_host` / `clear` / `verify` | … | Claude 订阅/主机登录同步 |

> 无 `admin_audit_*`：审计子系统已移除。  
> 连接包/领取码相关 RPC（`admin_connection_pack_get`、`admin_claim_list`、`admin_claim_revoke`）已随账号登录下线。

## Runtime

- `AWB_ENGINE=demo|claude|auto`（默认 `auto`：有 `claude` CLI 用真引擎，否则 demo）
- Demo：`WRITE path <<<\n...\n>>>`；`APPROVE tool=X detail=...`
- 产品：`AWB_CC_MGR_ENABLED` + per-operator daemon

## Path rules

- 所有 `path` **相对** workspace 目录
- `..`、绝对路径、盘符、UNC → `fs_path_invalid` / `fs_path_escape`
- 作用域：本 Operator Personal Root 下的 workspace
- 不能寻址其他 Operator root；解压防 zip-slip
- `<personal_root>/state/` 是进程运行时（socket/日志），`fs_*` / 下载上传一律 `fs_path_forbidden`；交互 `/term` 会 overlay 整棵 `state/`

## HTTP helpers

| path | notes |
|---|---|
| `GET /health` | 无鉴权 |
| `POST /auth/login` | 账号登录：`{operator, password}` → `{access_token, operator, display_name}`（IP 级限流） |
| `POST /auth/logout` | 吊销当前会话 token（Bearer，幂等） |
| `GET /whoami` | 同 RPC whoami |
| `POST /fs/upload` | multipart：`workspace`, `path`, `file`（max 100MiB）；属主 chown operator |
| `GET /fs/download` | query：`workspace`, `path` → 流式下载 |
| `GET /events` / `GET /stream` | SSE |
| `WebSocket /cc-mgr` | 产品 Claude 路径 |
| `GET /admin/` | Admin SPA |
| `GET /admin/processes` | 进程列表 |
| `POST /admin/reap` | 强制回收 |

## 个人工作区磁盘配额（workspace quota）

沙箱 = `<data>/operators/<name>/`（`home` + `workspaces` + `state`）。配额统计整棵 personal_root，`os.walk` 累加（不跟符号链接），模块内缓存 60s；server 侧写盘/删除后立即失效。

**配置**（默认**关闭**=不限，避免存量账号被卡）：
- 全局：`platform_settings` 的 `workspace.quota_enabled` + `workspace.quota_bytes`（管理端「设置 → 平台」）；env/TOML 引导 `AWB_WORKSPACE_QUOTA_ENABLED` / `AWB_WORKSPACE_QUOTA_BYTES`。
- 每账号覆盖：`operators.workspace_quota_bytes`（`admin_operator_update` 写）——`NULL` 跟随全局，`0` 不限，`>0` 自定义字节。
- `admin_platform_settings_get` snapshot 的 `workspace` 段含 `quota_enabled` / `quota_bytes` / `quota_min_bytes` / `quota_max_bytes`。

**三层拦截**：
1. **L1 写前检查**：`fs_write` / `fs_write_bytes` / `fs_extract_archive` / `skill_*_package` / `worktree_create` 及 `POST /fs/upload` 流式累计，超限拒绝，错误码 `workspace_quota_exceeded`（HTTP 403 / 上传 413）。`fs_delete` / 写成功后刷新用量缓存。
2. **L2 会话闸门**：`spawn_as_operator` 在配额超限时**拒绝启动 agent/cc-mgr 进程**（新 turn 起不来），错误码 `workspace_quota_exceeded`。
3. **L3 只读冻结（Linux bwrap）**：交互 `/term` 超限时 `personal_root`（home/workspaces）以 `--ro-bind` 挂载，沙箱内写文件直接 EROFS；仍可读、可清理。Windows dev 无 bwrap，靠 L1/L2。

`admin_operator_get` 返回 `workspace_quota_bytes`（原始覆盖）、`workspace_quota_enabled` / `workspace_quota_limit`（实际生效）、`workspace_usage_bytes` / `workspace_quota_used_percent`（当前用量）。
