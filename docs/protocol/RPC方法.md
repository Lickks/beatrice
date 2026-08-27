# Beatrice 核心接口

接口实现以 `server/awb_server` 为准。Control Plane 与 Execution Node 对外能力严格分离。

## 凭证边界

| 凭证 | 签发方 | 使用范围 | 保存位置 |
|---|---|---|---|
| Control session | CP | 刷新节点票、登出 | 客户端 Electron main；CP 保存哈希 |
| Node access token | CP | 用户直连归属节点 | 客户端 Electron main；节点用 CP 公钥验签 |
| Node credential | CP 创建节点时生成 | 节点注册、心跳 | 节点保存明文；CP 保存哈希 |
| Node admin token | CP | CP 调节点管理接口 | 短期按次使用 |
| Admin token | CP 部署配置 | CP Admin Web 和管理 API | CP 运维侧 |
| Claude OAuth | Claude | 节点执行 Claude | 仅归属节点 |

Control session 和 Node access token 不暴露给 renderer。Node access token 含用户、节点和 assignment revision，只能访问签发时的归属节点。

## Control Plane HTTP

### 用户登录

| method | path | auth | body / result |
|---|---|---|---|
| `POST` | `/auth/login` | 无 | `{username, password}` → Control session、用户信息、节点地址、Node access token 和各自过期时间 |
| `POST` | `/auth/refresh-node-token` | Control session | 刷新 Control session 和 Node access token，返回当前归属节点 |
| `POST` | `/auth/logout` | Control session | 吊销当前 Control session |

客户端向当前填写的 CP 提交账号密码。登录后，用户业务请求不经过 CP。

### 节点注册

| method | path | auth | notes |
|---|---|---|---|
| `POST` | `/node/register` | Node credential | 节点注册并取得用户投影和配置 |
| `POST` | `/node/heartbeat` | Node credential | 上报资源、Claude 状态、活动会话、用量和投影 revision |

### 管理与发版

| path | auth | notes |
|---|---|---|
| `/admin/` | Admin token | 唯一的 Admin Web |
| CP `admin_*` RPC | Admin token | 用户、节点、归属、汇总用量、设置和客户端版本管理 |
| `/client-updates/*` | 按具体资源要求 | 客户端版本清单、安装包和公告 |

用户创建和编辑时必须显式指定节点；不自动分配，也不限制单节点人数。客户端版本只在 CP 发布。

## Execution Node RPC

`POST /rpc`

```json
{
  "method": "<name>",
  "params": {}
}
```

请求使用 `Authorization: Bearer <node_access_token>`。成功返回 `{ "result": ... }`，失败返回 `{ "error": "...", "code": "..." }`。

### 工作区与文件

| method | params | result / notes |
|---|---|---|
| `whoami` | — | 当前用户投影和节点身份 |
| `workspace_list` | — | 工作区列表 |
| `workspace_create` | `name` | 创建工作区 |
| `workspace_get` | `name` 或 `id` | 工作区详情 |
| `workspace_delete` | `name` 或 `id`, `confirm_name` | 永久删除自己的工作区（账本行 + 磁盘目录）。`confirm_name` 必须与工作区名全等；`default` 拒绝删除 |
| `workspace_exec` | `workspace`, `cmd`, `cwd?` | 工作区内一次性命令 |
| `git_status` | `workspace`, `cwd?` / `path?` | 文件树 git 装饰：`{is_git_repo, files:[{path,kind}], truncated}`。kind 为 untracked/added/modified/deleted/renamed。不含 diff |
| `git_check_ignore` | `workspace`, `paths`，`cwd?` / `path?` | 文件树 gitignore 置灰：对已列出的相对路径跑 `git check-ignore`，返回 `{paths, truncated}`。失败空列表 |
| `git_exec` | `workspace`，`argv` 或 `commands`（二选一），`cwd?`，`stdin?`，`timeout_sec?`，`max_stdout_bytes?` | 桌面「审查」面板的 git 通道：以 operator 身份在工作区跑白名单 git。单条返回 `{exitCode, stdoutBase64, stderr, truncated, timedOut, workspaceRoot, cwd}`；`commands` 为同形对象数组（最多 32 条），一座沙箱顺序执行，返回 `{results, workspaceRoot}`。argv 是位置参数数组（不过 shell）；读命令白名单见 `git_exec.READ_COMMANDS`，写命令为 add/apply/clean/commit/push/reset/restore/rm；`--output` / `--exec` / `--upload-pack` / `--receive-pack` / `--ext-diff` / `--textconv` 一律拒绝，`config` 只允许 `--get/--get-all`。写命令按工作区串行 |
| `model_oneshot` | `prompt`, `model?`, `max_tokens?` | 单次文本补全，桌面所有辅助模型调用的唯一通道（会话自动起标题、重命名 Magic、置顶卡摘要、help 兜底、Auto 审阅、提交信息生成）：`{text, model, elapsedMs}`。不是聊天通道——无工具、无流式、无上下文；prompt ≤ 24000 字符、`max_tokens` ≤ 1024、输出 ≤ 4000 字符，独立限流桶缺省 60 次/分钟/operator（`AWB_ONESHOT_RATE_LIMIT_PER_MIN` 可调）。模型缺省取目录里的轻量档（flash / lite / mini / haiku / nano），token 用量以 `source=oneshot` 记进 operator 账 |
| `fs_list` | `workspace`, `path?` | 目录列表 |
| `fs_read` | `workspace`, `path` | 读取文本 |
| `fs_write` | `workspace`, `path`, `content` | 写入文本 |
| `fs_write_bytes` | `workspace`, `path`, `content_base64` | 写入二进制 |
| `fs_mkdir` | `workspace`, `path` | 创建目录 |
| `fs_rename` | `workspace`, `from_path`, `to_path` | 移动或重命名 |
| `fs_delete` | `workspace`, `path` | 删除文件或目录 |
| `fs_extract_archive` | `workspace`, `path`, `dest?` | 安全解压 zip |

所有文件路径相对 workspace；拒绝 `..`、绝对路径、盘符、UNC 和跨用户目录访问。`state/` 不对文件接口开放。

### 会话与模型

| method | params | result / notes |
|---|---|---|
| `session_list` | — | 当前用户会话列表 |
| `session_create` | `workspace`, `title?`, `engine?` | 创建会话 |
| `session_get` | `session_id` | 会话详情 |
| `session_set_resume` | `session_id`, resume 字段 | 更新 Claude resume 绑定 |
| `model_list` | — | 当前认证模式的节点模型目录、`auth_mode` 和权限能力。网关与订阅目录互不合并。网关模式下目录**就是** `/v1/models` 的实时清单，`default_model` 恒为 `null`（没有默认模型这个概念，新会话取列表第一个）；清单拿不到时 `models` 为空、`source=unavailable`，不再合成条目顶上。订阅模式仍会给出 `default_model` |
| `agent_capabilities` | `agent?` | Claude 能力描述，含当前 `auth_mode` |

产品聊天通过节点 `/cc-mgr` WebSocket，不通过 RPC 启动 turn。

### 技能与插件

| method | notes |
|---|---|
| `skill_list`、`skill_read`、`skill_list_files` | 读取个人或项目技能 |
| `skill_install`、`skill_install_package`、`skill_write`、`skill_uninstall` | 管理当前用户技能 |
| `plugin_list`、`plugin_install_package`、`plugin_uninstall` | 管理当前用户 Claude 插件 |
| `ssh_host_list`、`ssh_host_add`、`ssh_host_update`、`ssh_host_remove`、`ssh_host_test` | 管理当前用户 SSH 远程主机清单；添加前从执行节点测连 |

## Execution Node HTTP 与 WebSocket

| path | auth | notes |
|---|---|---|
| `GET /health` | 无 | 返回 `role=execution-node` 和 `node_id` |
| `POST /fs/upload` | Node access token | multipart 上传到当前用户 workspace |
| `GET /fs/download` | Node access token | 下载当前用户 workspace 文件 |
| `WebSocket /fs/watch` | Node access token | 监听当前用户 workspace 文件变化；query 为 `workspace`、`path?`，帧为 `ready` 或 `events` |
| `WebSocket /cc-mgr` | Node access token | Claude 对话、流式结果和工具审批 |
| 节点终端 WebSocket | Node access token | 当前用户工作区终端 |
| `/internal/admin/*` | Node credential 或 Node admin token | CP 管理调用与节点本地应急 CLI |

Execution Node 不提供 `/admin/`、`/auth/login`、`/client-updates/*` 或全局管理 RPC。
