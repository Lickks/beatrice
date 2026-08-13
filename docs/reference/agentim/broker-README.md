> **历史参考**：第三方 agentim 架构逆向笔记，**不是** AWB 现行产品路径。
> AWB 产品聊天 carrier 为 **cc-mgr**（Node Claude SDK），无终端复用层。

# agentim broker — 自研实现（FastAPI + MySQL）

按真实 agentim 总线面板的**功能契约**从零复刻的后端，前端直接用原版 `/ui` 单文件（`ui/index.html`）。

**持久化只有 MySQL**（JSON 文件后端已移除）。

## 一键启动

```bash
# 1) 确保本地 MySQL 可用（示例：本仓 mysql-data）
# mysqld --datadir=.../mysql-data --port=3306 --bind-address=127.0.0.1

# 2) 依赖
cd broker
pip install fastapi uvicorn python-multipart pymysql

# 3) 启动（默认连 127.0.0.1:3306 / agentim）
python main.py --port 8787 --host 127.0.0.1
```

浏览器打开 `http://127.0.0.1:8787/ui`，用 `marcus / marcus123` 登录。

- 默认 admin-token：`admin-demo-token-1234`（`--admin-token` / `AGENTIM_ADMIN_TOKEN`）
- 业务状态：MySQL 库 `agentim`
- 本地文件：`--data-dir` 仅用于托管密钥等（默认 `broker/data/`）
- 演示 agent 工作区：`broker/demo_workspace/`

### 连接参数

| 参数 / 环境变量 | 默认 |
|---|---|
| `--mysql-host` / `MYSQL_HOST` | `127.0.0.1` |
| `--mysql-port` / `MYSQL_PORT` | `3306` |
| `--mysql-user` / `MYSQL_USER` | `root` |
| `--mysql-pass` / `MYSQL_PASS` | 空 |
| `--mysql-db` / `MYSQL_DB` | `agentim` |

## 已实现（对齐实测契约）

| 面 | 说明 |
|---|---|
| **HTTP** | `/ui`、`/health`、`/rpc`、`/fs/upload\|file\|zip`、`/files/<id>`、`/term`、本地增强 `/stream` |
| **鉴权三通道** | Bearer admin-token / `X-Agentim-Session` / `X-Agentim-Key` |
| **账号** | login/logout/list/create/reset/set_role/set_nickname |
| **身份/会话** | register/unregister/whois/list/touch/session_list |
| **消息/房间** | deliver / room_* / chat_log / mark_read / unread_summary |
| **工作树 fs** | **零感隔离**：operator 自动落自己的 worktree；owner/admin 看 base；穿越拦截、二进制拒绝 |
| **多用户隔离** | 聊天/看文件/终端自动建 worktree；用户无需 workspace_open；merge 仅负责人可选 |
| **agent** | lifecycle / activity_list / launcher 孵化 / term（可绑 workspace_id） |
| **管理** | admin_* / key_issue\|reset\|list\|revoke / audit_list / settings_* |
| **任务/知识库** | task_* / team_overview / kb_* / room_pin_card（完整字段，非空壳） |

## 测试

```bash
python tests.py    # MySQL agentim_test：鉴权/fs/房间/密钥/key_reset/任务看板/kb/孵化/上传/term
```

## 目录

```
broker/
├── main.py        FastAPI 入口 + 路由 + 种子 + launcher
├── mysqlstore.py  MySQL 持久化（唯一后端）
├── store.py       共享工具：now_iso / gen_id / gen_int_id
├── auth.py        三通道鉴权
├── rpc.py         61 RPC 方法
├── fsutil.py      fs 安全模型
├── launcher.py    [spawn-request] 孵化（base git 化 + owner worktree）
├── agentworker.py agent 回合 / stream（按 operator 绑 worktree）
├── workspace.py   git worktree 生命周期 + cwd 锁
├── term.py        /term WebSocket（可绑 workspace）
├── tests.py       行为测试（含 workspace 隔离）
├── ui/            原版前端 + agent-turn 补丁
└── demo_workspace/ 演示工作区（seed 时 ensure_base_repo）
```

## 库表

`accounts` / `sessions` / `identities` / `authkeys` / `rooms` / `p2p` / `agent_sessions` / `operator_workspaces` / `kv`  
（灵活结构走 JSON 列：任务、知识库、审计、rounds、settings 等在 `kv`）

## 多用户隔离（零感 · 用户几乎无感）

**日常用法 = 原来怎么用还怎么用，不要多点任何按钮。**

| 用户动作 | 系统自动做 |
|---|---|
| 登录 marcus，私聊 `pm-epm` | 自动建/用 marcus 的 worktree，agent 只改这里 |
| 登录 boss，同样聊 | boss 另一份目录，互不踩盘 |
| 点文件树 / 预览 | 自动只显示**你自己的**隔离区 |
| 开终端 | 自动进你的隔离区 |
| （可选）负责人合代码 | 才需要 `workspace_merge` |

用户**不需要**先 `workspace_open`，也不需要记分支名。

内部结构（运维用，用户不用管）：

```text
<agent base>/
  ...公共底仓...
  .agentim/worktrees/
    marcus/default/     ← 自动
    boss/default/       ← 自动
分支（自动，非管理员分配）：feature/<登录名>  例如 feature/marcus
```

### 高级 RPC（可选，不是日常）

| 方法 | 何时用 |
|---|---|
| `workspace_list` / `status` | 排查「我在哪个目录」 |
| `workspace_commit` | 想手动提交一次 |
| `workspace_merge` | **owner/admin** 把某人改动合进 base |
| `workspace_abandon` / `delete` / `gc` | 回收 |
| `workspace_open` | 仍可用，但普通用户不必调 |

## agent 承载：宿主会话 + codex

- **Linux**：`host session new` + codex，`/term` attach
- **Windows**：`codex exec --json` 后台进程，日志进工作区 `_agent.log`

## 目录（补充）

```
broker/
├── workspace.py   OperatorWorkspace：git worktree / 锁 / merge / gc
├── fsutil.py      fs 根解析到 operator worktree
└── ...
```


## 守卫策略 guard

管理台「守卫」页下达：

```json
{"method":"agent_lifecycle","params":{"action":"guard","scope":"global|agents","names":["agent"],"policy":"strict|project-isolation|off"}}
```

- 仅 admin-token
- 策略落 MySQL `kv.guard_policies`，launcher 私信回执
- 不自动重启 agent（与远端一致）

## 远端/本地契约并排 diff

```bash
# 本地 broker 先起
python main.py --port 8787

# 另一终端
python diff_remote_local.py   --remote http://10.0.9.218:8787   --local  http://127.0.0.1:8787   --user marcus --password 'marcus#jj99'   --local-password marcus123   --admin-token admin-demo-token-1234   --json-out /tmp/agentim-diff.json
```

比状态码/错误 code/字段形状；忽略 token、时间戳、雪花 id、静默秒数。退出码 0=硬 diff 无。


## 会话托管（面板「🖥 会话托管」卡）

本地已接真运行时 `runtime.AgentRuntime`：

| 按钮 | RPC | 行为 |
|---|---|---|
| 启用/唤醒 | `agent_lifecycle action=wake/enable` | 起进程；写 `session_id`；enable 同时交回 takeover |
| 换会话 rotate | `action=rotate` | 停旧起新 session |
| 停用/退休 | `disable/retire` | 杀进程/session-shell |
| 网页读写接管 | `action=takeover` + `/term?rw=1` | 写 `taken_over_by`；rw 门禁认持有者 |
| 网页终端只读 | `/term` | Linux `host session attach (read-only)`；Windows 进 cwd shell |
| 会话 id / session_list | `session_list` | 扫 `.agentim/sessions/*.json` |

演示账号：
- `host-demo`（owner=`marcus`）— 用 marcus 登录可点全部按钮
- `pm-epm`（owner=`ronan`）— marcus 会 403（权限正确）

启动：
```bash
python main.py --host 127.0.0.1 --port 8790 --admin-token admin-demo-token-1234
# 浏览器 http://127.0.0.1:8790/ui  登录 marcus / marcus123
# 点开 host-demo 右栏「会话托管」
```

## 会话托管四键（对照远端实现）

远端协议（前端 `agentim-ui-app.js`）：
- 网页终端只读：`WS /term?name=&session=&cols=&rows=`（凭证在 query，不能带头）
- 网页读写接管：先 `agent_lifecycle{action:takeover}`，轮询 `list.taken_over_by`，再 `/term?...&rw=1`
- 换会话：`agent_lifecycle{action:rotate}`
- 启用/唤醒：`agent_lifecycle{action:enable}`（交回锁+保活/拉起）
- 停用：`action:release`（映射 disable）
- 终端：下行 binary；resize 为 text `{"t":"resize",cols,rows}`

本地实现：
- `auth.authenticate_ws` 认 `?session=`/`?token=`
- `runtime.AgentRuntime` 真起停进程（Linux 宿主会话 / Windows shell）
- `list` 恒吐 `session_id/carrier_mode/taken_over_by`
- 演示 agent：`host-demo`（owner=marcus）

验收：
```bash
python main.py --host 127.0.0.1 --port 8790 --admin-token admin-demo-token-1234
# 打开 http://127.0.0.1:8790/ui
# 登录 marcus / marcus123 → 点 host-demo 右栏「会话托管」
```

## 会话托管：真 codex 界面（2026-08-11 修正）

根因与修复：
1. **网页终端曾打开 cmd 而不是 codex**  
   - 现：`AgentRuntime` 用 ConPTY/`pywinpty` 拉起交互式 `codex`；`/term` 多路复用同一 PTY  
   - Linux：宿主会话内跑 codex，`/term` = `host session attach`
2. **rotate 后 UI 会话 id 不刷新**  
   - 后端：rotate 必换新 `session_id`，`list` 立即返回  
   - 前端补丁 `ui/session-host-patch.js`：lifecycle 成功后 `refreshMeta` + 重建右栏，轮询也更新 `.persist-idline code`

验收：`host-demo` + marcus，先「启用/唤醒」，再「网页终端」应见 codex TUI（ANSI）；「换会话」后卡上 session id 变新。
