# Agent Workbench — Cindy 底座 + 应用层远程执行计划

> 状态：**历史主计划**（能力已大体落地；现行运维看 README / runbook）  
> 日期：2026-08-12（第二版，纠正远程模型）  
> 取代：第一版「Cindy + SSH 远程工作区」草案；Codexia / CloudCLI 双轨仍作废  
>
> **品牌更正（2026-08-14）**：文中「Cindy」多指 **开源 monorepo 底座** 与 fork 工程。  
> 对用户交付的桌面客户端产品名是 **Beatrice**。现行术语见 [`CONTEXT.md`](CONTEXT.md)。

---

## 0. 一句话

**桌面用 Cindy fork（产品品牌 Beatrice）；远程用 agentim 同构的应用服务器（HTTP/WS + Access Token），在 Linux 上管 Personal Root 与 Claude Code。**  
正式入口不是 SSH，不是网页 IM 总线。

---

## 1. 从 agentim 继承什么、丢掉什么

### 1.1 agentim 真实形态（事实）

```text
客户端（原版是浏览器 /ui）
    │  HTTP POST /rpc
    │  HTTP /fs/*
    │  WS   /term
    │  鉴权：Session / admin-token / Key
    ▼
Linux broker（同机）
    ├── 账号与会话状态
    ├── 工作树 fs（锁在会话 cwd）
    ├── launcher / runtime 起 agent（cc-mgr + claude/codex）
    └── 消息/房间/群聊 …
```

要点：

- 远程 = **应用协议**，不是 SSH  
- Agent 与文件在 **服务器本机**，由 broker 孵化/attach  
- 鉴权是 **应用层凭证**，不是系统登录壳  

### 1.2 我们要保留的

| agentim | Workbench |
|---|---|
| 远程 broker 管进程与目录 | **Workbench Server** 管 Claude + Personal Root |
| 应用层鉴权 | **管理员签发 Access Token** |
| `fs_*` 相对路径 + 防穿越 | **fs API，根锁 Personal Root** |
| runtime / launcher 起 agent | **Engine Runtime：Claude Code + resume** |
| 可选 `/term` 式 PTY | MVP 可后置；先 Turn/会话流 |

### 1.3 我们明确丢掉的

- 群聊 / 房间 / 私信总线 / 看板杂项  
- 同群可读他人工作树  
- 以 `account_login` 密码门户为主（可保留 admin 运维口；Operator 以 token 为主）  
- 以 Codexia / codexia-web 为 UI  
- **以 SSH 作为产品主路径**（运维可 SSH 上机，用户不靠 SSH 干活）

---

## 2. 目标架构

```text
┌─────────────────────────────────────┐
│ Operator 本机                        │
│  Cindy fork（Electron 桌面）         │
│  - Skip Cindy 云                     │
│  - 默认仅 Claude harness 体验/UI     │
│  - 远程 transport → 我们的 Server    │
│  - Access Token（本地安全存储）      │
└─────────────────┬───────────────────┘
                  │ HTTPS/WSS（内网可 HTTP）
                  │ Authorization: Bearer <token>
                  │ /rpc | /fs/* | /events|/stream | (可选 /term)
                  ▼
┌─────────────────────────────────────┐
│ 共享 Linux：Workbench Server         │
│                                      │
│  Access Gateway                      │
│    token → operator_id → personal_root│
│                                      │
│  Session / Turn 服务                 │
│    创建会话、发 Turn、审批回调、resume  │
│                                      │
│  FS 服务                             │
│    list/read/write/upload 锁在 root  │
│                                      │
│  Engine Runtime                      │
│    每 Turn / 可 resume 起 Claude Code│
│    服务器已登录的 Claude 账号（MVP） │
│                                      │
│  /data/operators/<op>/               │
│    workspaces/<ws>/                  │
└─────────────────────────────────────┘
```

### 2.1 概念映射

| 术语 | 含义 |
|---|---|
| **Client** | Cindy 桌面 fork：聊天/文件树/审批 UI；远程走我们的 API |
| **Workbench Server** | 类 agentim broker 的精简服务：鉴权 + fs + session + Claude runtime |
| **Access Token** | 管理员签发；持 token = Operator 身份 |
| **Personal Root** | 该 Operator 在服务器上的目录根；一切 Workspace 在其下 |
| **Agent Session** | 服务端会话实体，绑定 Workspace + Claude resume id |
| **Turn** | 一次用户输入 → Claude 执行闭环（可含工具与审批） |
| **Engine** | Claude Code（服务器进程，非客户端本机默认干活） |

### 2.2 与错误路径的对比

| | 错：Cindy 默认 SSH remote | 对：本计划 |
|---|---|---|
| 连接 | `maker-remote-ssh` + 系统账号 | **Token + HTTP/WS** |
| 文件 | 远端 SFTP/file-service over SSH | **Server `fs_*`** |
| Agent | SSH 上 cc-manager | **Server Runtime 起 Claude** |
| 多用户 | OS 用户/SSH key | **Token → Personal Root**（底层仍可用 Unix 权限加固） |
| 像谁 | Cindy 个人远程开发机 | **agentim 远程工作台** |

Cindy 上游 SSH 能力：**可作实现参考或运维旁路，不作产品主入口。**

---

## 3. 仓库结构（新仓 / 重置仓）

```text
agent-workbench/                 # 独立 git 仓
  README.md
  docs/
    CONTEXT.md
    plan-cindy-primary.md        # 本文件
    adr/
      0002-cindy-primary-base.md
      0003-app-protocol-not-ssh.md
    protocol/
      rpc-methods.md             # 方法清单与鉴权等级
      events.md                  # 流式事件
    runbook-server.md
    runbook-beatrice.md
  server/                        # Workbench Server（建议 Python 先，可后迁 Go）
    awb_server/
      main.py
      auth.py                    # Bearer token
      rpc.py
      fs.py
      sessions.py
      runtime_claude.py
      store.py                   # sqlite/mysql
    pyproject.toml / requirements.txt
  control/
    awbctl.py                    # operator create, token issue/revoke, root ensure
  beatrice/                      # Beatrice 桌面（Cindy monorepo fork / nested git）
    # branch awb/primary
    # 补丁：远程 transport → AWB Server；裁剪云/IM/Codex
  deploy/
    config.example.toml
    systemd/awb-server.service
  archive/                       # 可选：旧 codexia/gateway 快照
```

旧 `agent-workbench` 里的 Codexia `ui/`、HTTP 薄网关若与本 Server 重名，**以本计划 Server 为准重建**，不继续编 codexia-web。

---

## 4. 协议草案（MVP）

风格对齐 agentim：`POST /rpc` + `{ "method", "params" }` → `{ "result" }` / error；流式用 SSE 或 WS。

### 4.1 鉴权

| 通道 | 用法 |
|---|---|
| `Authorization: Bearer <access_token>` | Operator 全部业务 API |
| `Authorization: Bearer <admin_token>` | 管理：发 token、列 operator（也可只走 awbctl 本机） |

无自助注册。Token 由 `awbctl token issue` 生成，只显示一次明文，库内只存哈希。

### 4.2 核心 RPC（MVP）

| method | 说明 |
|---|---|
| `whoami` | 当前 operator、personal_root 展示名 |
| `workspace_list` / `workspace_create` | 仅 Personal Root 下 |
| `session_list` / `session_create` / `session_get` | 绑定 workspace |
| `turn_start` | 用户消息 + session → 启动/resume Claude |
| `turn_interrupt` | 中断当前 turn |
| `approval_resolve` | 批准/拒绝工具或改文件（映射 Claude 审批） |
| `fs_list` / `fs_read` / `fs_write` | 相对路径，防 `..`，根=workspace 或 personal root 策略二选一（默认 workspace） |
| `fs_mkdir` / `fs_delete` | MVP 可选 |

HTTP 辅助：

| 路径 | 说明 |
|---|---|
| `GET /health` | 探活 |
| `POST /fs/upload` | 上传到 workspace 相对路径 |
| `GET /fs/file` | 下载 |
| `GET /events` 或 `WS /stream` | turn 事件流（text/tool/approval/done/error） |

`/term`：**非 MVP**；需要时再做 PTY attach。

### 4.3 路径安全（硬约束）

- 所有 fs 路径必须相对  
- 规范化后不得逃出 Personal Root（及当前 workspace 策略）  
- 拒绝绝对路径、`..`、奇怪分隔符穿越  
- Server 进程以最小权限跑；有条件时 per-operator Unix 用户 + 目录 0700  

### 4.4 Claude Runtime 策略（对齐既定产品）

- Engine = **Claude Code**  
- MVP：**每 Turn 起进程 + resume id**（CONTEXT 已锁）  
- 凭据：服务器机器上已登录 Claude（共享）  
- 审批：Claude 权限请求 → 事件推客户端 → `approval_resolve`  

---

## 5. Cindy 客户端改造范围

原则：**少动 maker-core 热路径**；改「连哪、默认啥、藏啥」。

| ID | 改动 |
|---|---|
| C1 | Skip Cindy 云 / 不依赖官方 endpoint 完成主路径 |
| C2 | 默认 UI 路径只暴露 Claude 相关能力；藏 Codex 主入口 |
| C3 | **新增 AWB Remote Provider**：Base URL + Access Token；所有会话/文件/turn 走 Server |
| C4 | 文件树数据源改为 Server `fs_*`（不是本机盘，也不是默认 SSH remote-file） |
| C5 | 会话列表/发送/流式事件对接 `session_*` / `turn_*` / `/stream` |
| C6 | 审批 UI 对接 `approval_*` 事件 |
| C7 | 藏 IM、手机强引导、云计费等 |
| C8 | 设置页：Server URL + Token 粘贴/导入（管理员发的连接包） |

**不要**：把产品做成「填 SSH Host 就完事」。  
**可以**：内部若复用 Cindy 的部分 session 状态机/UI 组件，但 transport 必须是 AWB。

连接包（`awbctl client-profile`）内容示例：

```json
{
  "server_url": "https://awb.internal.example",
  "access_token": "<once>",
  "operator": "alice",
  "display_name": "Alice"
}
```

---

## 6. 服务端实现策略

### 6.1 语言与起点

- **MVP 建议 Python（FastAPI）**：agentim_recon/broker 已有可抄的 auth/fs/runtime 形状，迭代快  
- 协议稳定后再视需要用 Go 重写（原版 agentim 是 Go）  
- **不要**再以 Rust codexia-web 为阻塞项  

### 6.2 可从 agentim_recon 借鉴的模块形状

| 借鉴 | 用途 | 不要照搬 |
|---|---|---|
| `auth` 分通道 | Bearer token 校验 | 三套头并存的复杂度可先压成 token+admin |
| `fsutil` 路径锁 | Personal Root 沙箱 | 同群可读 |
| `runtime` / `launcher` | 起停 agent、session 元数据 | 群消息 spawn-request、房间 |
| `workspace` 隔离思路 | per-operator 目录 | 强制 git worktree 可后置 |
| `/term` | 以后 | MVP 不做 |

### 6.3 数据存储 MVP

- SQLite 或 MySQL：operators、token_hash、sessions、turns 元数据  
- 文件实体在磁盘 Personal Root  
- Claude resume id 落 session 行  

---

## 7. 分阶段执行

### Phase 0 — 文档与仓（0.5 天）

- [x] 本计划 + ADR-0002/0003 + CONTEXT 对齐（应用协议，非 SSH）  
- [x] 开独立 git 仓（或重置现仓），目录骨架 `server/` `control/` `beatrice/` `docs/`  
- [x] 归档旧 Codexia ui/gateway 为非主路径  

**完成**：README 只描述 Cindy + AWB Server；无「SSH 主路径」「编 codexia-web」作为 MVP。

### Phase 1 — Server 最小闭环（2–3 天）

- [x] `awbctl operator create` + `token issue` + 预建 Personal Root  
- [x] Server：`/health` `whoami` `fs_list/fs_read` `workspace_*`  
- [x] curl/httpie smoke：token A 读不到 B 的 root（`server/smoke_fs.py`）  
- [x] 无 Cindy 也能验收隔离  

**完成**：`SMOKE_FS_OK`。

### Phase 2 — Claude Turn Runtime（2–4 天）

- [x] `session_create` + `turn_start`  
- [x] 服务器调用 Claude Code（CLI；无 CLI 时 `AWB_ENGINE=demo` 跑通同契约）  
- [x] 事件流：output / tool / done / error（`GET /events` / `/stream`）  
- [x] resume id 写入并二次 turn 续聊  
- [x] 审批最小闭环（`APPROVE` + `approval_resolve`）  

**完成**：无桌面 UI，用脚本完成「发 turn → 远端改文件 → 再 fs_read 看到」。`python server/smoke_turn.py` → `SMOKE_TURN_OK`。

### Phase 3 — Cindy fork 接线（3–5 天）

- [x] clone Cindy → `beatrice/`，pin，`awb/primary`  
- [x] 新增 `@cindy/awb-remote`（HTTP/SSE client + 单测骨架）；runbook-beatrice  
- [x] desktop main：`awb/` store + IPC（import/clear/test/rpc）；preload `electronAPI.awb`  
- [x] 设置页「远程控制」顶部：`AwbServerSection` 导入连接包（**不走 SSH**）  
- [x] main `sessionBridge` + IPC：`workspace/session/turn/fs` + `smoke-turn-write`  
- [x] **聊天发送深接线**：`maker:send` 在 `remoteHostId==='awb'` 时走 live maker Session → `remoteCcQueryFactory` → cc-mgr  
 
- [x] **文件树深接线**：`file-browser` list/read/stat/write 在 `remoteHostId==='awb'` 时走 Server `fs_*`  
- [x] 设置页「打开 AWB 工作区会话」→ `sessionService.create({ remoteHostId:'awb', workingDir:'awb://default' })`  
- [x] 契约 smoke：`node scripts/smoke_awb_chat_fs_contract.mjs` → `SMOKE_AWB_CHAT_FS_OK`  
- [x] 审批闭环：SSE `approval` → `maker:interaction-request` → UI permission → `resolveInteraction` → `approval_resolve`（`approvalBridge.ts`）  
- [x] Alice/Bob 双人隔离验收脚本：`python scripts/smoke_awb_alice_bob.py` → `SMOKE_AWB_DUAL_OK`  
- [x] 审批 approve/deny 契约：`node scripts/smoke_awb_approval_contract.mjs` → `SMOKE_AWB_APPROVAL_OK`  
- [x] Phase 4 C1/C2/C7 产品默认裁剪（`awbProductMode` + `SMOKE_AWB_PRODUCT_MODE_OK`）  
- [x] Electron 依赖与启动：pnpm install + ensure-deps Electron ABI + `localDb.ensureReady.ok`（见 `docs/runbook-electron-dual.md`）  
- [x] 桌面路径双人协议 e2e：`node scripts/e2e_desktop_dual_http.mjs` → `E2E_DESKTOP_DUAL_HTTP_OK`  
- [ ] GUI 人工双人点验（窗口已可进 local；清单 `docs/runbook-dual-acceptance.md`）  

**完成（代码+自动化验收）**：P0–P4 主路径（含产品裁剪）+ 双人/审批 smoke。  
**待人工**：装桌面包后按 `docs/runbook-dual-acceptance.md` 点一遍 UI。  


### Phase 4 — 产品裁剪与发版（2–3 天）

- [x] C1/C2/C7 裁剪（`awbProductMode` 默认 ON）  
  - C1：signed-out 时 `maybeEnterAwbLocalMode` 进 local，云登录非硬门  
  - C2：新建会话 vendor 隐藏 `codex`/`pi`，默认 Claude（`cc`）  
  - C7：设置页隐藏 `im-bot`/`billing`；IM/billing visibility 强制关  
  - 关闭：`AWB_PRODUCT_MODE=0`  
  - smoke：`node scripts/smoke_awb_product_mode.mjs` → `SMOKE_AWB_PRODUCT_MODE_OK`  
- [x] `awbctl client-profile`（`token issue --profile` / `client-profile`）  
- [x] systemd 样例 + runbook（`deploy/systemd`、`docs/runbook-server.md`、`docs/runbook-beatrice.md`、`docs/runbook-dual-acceptance.md`）  
- [x] 双人验收脚本（`scripts/smoke_awb_alice_bob.py` → `SMOKE_AWB_DUAL_OK`）  
- [x] Electron 启动与 ABI 修复文档化（`docs/runbook-electron-dual.md`）  
- [ ] GUI 人工双人点验（连接包 `data/*-profile.json`）  

### Phase 5 — 硬化（随后）

- [x] 速率限制（`rate_limit.py`，默认 120/min/op；`AWB_RATE_LIMIT_*`）  
- [x] 审计日志（`data/audit.jsonl`，RPC/限流/reap）  
- [x] token 吊销即时生效（DB `revoked_at` + 进程内 denylist）  
- [x] 孤儿 Claude 进程回收（`process_registry` + 后台 reap + `/admin/reap`）  
- [x] smoke：`python scripts/smoke_awb_hardening.py` → `SMOKE_AWB_HARDENING_OK`  
- [x] **Linux 产品载体**：original-path **cc-mgr**（Node Claude SDK）承载产品聊天  
- [x] Docker lab：`deploy/docker` + 真实网关 env + health/cc-mgr  
- [ ] per-operator 系统用户 / 目录 ACL（OS 级；后续）  
- [ ] 上游 Cindy rebase 节奏  
 

---

## 8. 验收标准（MVP Done）

1. 管理员创建 Alice/Bob，各有 Personal Root 与 Access Token  
2. Alice 用 Cindy fork 配置 Server URL + Token，完成至少一次 Claude Turn，服务器文件被改  
3. Bob 的 token 无法 fs 读 Alice 路径、无法操作 Alice session  
4. 全程 **不需要** 用户配置 SSH 密钥到产品里  
5. 默认无群聊、无 Cindy 云登录硬依赖、无 Codex 主路径  
6. runbook：装客户端、发 token、吊销、看 Server 日志  

### 8.1 自动化覆盖（当前）

| 标准 | 自动化证据 |
|---|---|
| 1 Alice/Bob root+token | `smoke_awb_alice_bob.py` |
| 2 Turn 改文件 | `smoke_turn.py` / `smoke_awb_chat_fs_contract.mjs`（demo engine） |
| 3 Bob 隔离 | `smoke_awb_alice_bob.py` |
| 4 非 SSH | 产品路径 `remoteHostId=awb` + Token/HTTP；无 SSH 依赖 |
| 5 云/Codex/IM 默认裁剪 | `awbProductMode` 默认 ON：local 优先、藏 codex/pi、藏 im-bot/billing（`SMOKE_AWB_PRODUCT_MODE_OK`） |
| 6 runbook | `docs/runbook-*.md` + `deploy/systemd` |
| 7 Server=cc-mgr+Claude | Docker lab：cc-mgr + 真 CLI + 网关；health/ccmgr_status |

一键：`bash scripts/smoke_mvp_all.sh` 或 `pwsh scripts/smoke_mvp_all.ps1` → `SMOKE_MVP_ALL_OK`  

真机 UI（标准 2 的桌面点击）见 `docs/runbook-dual-acceptance.md`，需人工装客户端。  

---

## 9. 风险

| 风险 | 对策 |
|---|---|
| Cindy 与「非 SSH 远程」耦合深，接线量大 | 先 Server 脚本闭环（P1–P2），再改 Client；Client 进度不阻塞隔离与 Claude |
| Cindy 体量大、Electron 脆 | pin 上游；补丁最小化；Linux/mac 优先编客户端 |
| Claude CLI/SDK 事件映射费劲 | 先单通路跑通再对齐审批/流式美化 |
| 共享 Claude 账号限流 | 文档写明；后期 per-op 凭据 |
| 又滑回 SSH | ADR-0003 钉死；评审时看正式入口是否只有 Token+URL |

---

## 10. 工作量粗估

| 阶段 | 人日 |
|---|---|
| P0 仓与文档 | 0.5 |
| P1 Server fs+token | 2–3 |
| P2 Claude runtime | 2–4 |
| P3 Cindy 接线 | 3–5 |
| P4 裁剪发版 | 2–3 |
| **MVP 合计** | **约 2–3 周** |

---

## 11. 立即下一步

1. ~~开新 git 仓 / 重置目录骨架~~  
2. ~~写 ADR-0003（应用协议非 SSH）并刷新 CONTEXT~~  
3. ~~实现 Phase 1 Server + awbctl smoke~~（`python server/smoke_fs.py`）  
4. ~~Phase 2：Claude Turn Runtime~~（`python server/smoke_turn.py`）  
5. **Phase 3**：Cindy fork AWB Remote Provider 接线（`beatrice/` 已 pin `awb/primary`）  

**当前指令约束**：已下令执行；按 Phase 顺序推进。

---

## 12. 文档关系

| 文件 | 状态 |
|---|---|
| `plan-cindy-primary.md` | **本文件 = 现行计划** |
| `adr/0002-cindy-primary-base.md` | Cindy 为客户端底座（须与本版远程模型一致修订） |
| `adr/0003-app-protocol-not-ssh.md` | 远程模型决策（待写入） |
| `plan-codexia-primary.md` | SUPERSEDED |
| agentim_recon broker | **Server 行为参考实现**，非产品 UI |
