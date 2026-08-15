# Agent Workbench (AWB)

小团队共享 Linux 上的 **Claude Code** 工作台：桌面客户端 **Beatrice** 导入连接包，经应用协议连接 Server；Server 管理每人独立工作区与 Claude 进程。

| 层 | 选型 |
|---|---|
| 桌面客户端 | **Beatrice**（本产品名）— 基于开源 [Cindy](https://github.com/makecindy/cindy) **v0.1.44** 线整仓 fork（`beatrice/`），产品默认裁剪 |
| 远程 | **应用协议**（HTTP/WS + Access Token），对齐历史 agentim，**不是 SSH 主路径** |
| 引擎 | 服务器 Claude Code；产品聊天走 **cc-mgr**（Node Claude SDK WebSocket） |
| 供给 | Admin Web `/admin/` + `awbctl`：账号 / Token / 连接包 / 隔离；元数据 **MySQL** |
| 隔离 | 每 Operator 独立 Linux uid + HOME/workspace/state；可选 bwrap 沙箱 |

### 命名

| 名称 | 含义 |
|---|---|
| **Beatrice** | 对用户展示的桌面客户端 / 产品品牌（`productName`、`BRAND_NAME`） |
| **Cindy** | 上游开源项目与 monorepo 底座；包名仍多 `@cindy/*`，代码路径 `beatrice/` |
| **AWB / Workbench** | Server + Admin + 协议 + 供给；Beatrice 的远程工作台形态 |

### 底座版本（Cindy）

桌面工程 `beatrice/` 是 [makecindy/cindy](https://github.com/makecindy/cindy) 的 git submodule / fork，**不是**从零写的客户端。

| 项 | 值 |
|---|---|
| 上游仓库 | [github.com/makecindy/cindy](https://github.com/makecindy/cindy) |
| 对齐的官方 tag | **[v0.1.44](https://github.com/makecindy/cindy/releases/tag/v0.1.44)**（2026-08-11） |
| fork 点（上游 `main`） | `764d0b942` · `v0.1.44-70-g764d0b942`（2026-08-12，Cindy `main` 比 tag 多 70 个提交） |
| 当前子模块 | `7f6000c9c` · `v0.1.44-170-g7f6000c9c`（fork 点之上的 Beatrice / AWB 改动） |
| 分支 | 子模块工作在 `awb/primary`；上游跟踪 `origin/main` |

说明：

- Cindy 另有一个更早的 `v1.0.0` tag（2026-07-25），**不是**本仓底座。当前线以 **v0.1.44** 为准。
- 子模块 URL 仍指向 Cindy 上游仓；产品改动落在 `awb/primary`，不要默认当成能直接快进上游 `main`。
- 核对命令：`git -C beatrice describe --tags --long`（应类似 `v0.1.44-*-g<sha>`）。

## 架构

```text
Beatrice 桌面 ──HTTPS/Token──► Nginx ──► AWB Server :8788
                                         │
                                         ├─ MySQL（账号 / token / 会话元数据）
                                         ├─ /data/operators/<user>/（HOME + workspaces + state）
                                         └─ per-operator cc-mgr + Claude Code
```

- 连接包（扁平 JSON）：`server_url` + `access_token` + `operator` + `display_name`
- 产品会话：`remoteHostId === 'awb'`，模型目录来自 Server catalog
- 文件树 / 上传下载 / 审批：走 Server `fs_*` / SSE，不走 SSH

## 仓库目录结构

```text
agent-workbench-cindy/          # 本仓：AWB 服务端 + 供给 + Beatrice 客户端
├── README.md                  # 产品总览、目录、快速开始、文档索引
├── AGENTS.md                  # 给 coding agent / 协作者的工作区硬约定
├── .gitmodules                # 子模块：beatrice → Cindy fork
│
├── beatrice/                  # 【桌面客户端】产品名 Beatrice（Cindy monorepo fork / git submodule）
│   ├── apps/desktop/          # Electron 主进程 + preload + renderer
│   ├── packages/              # monorepo 包（含 @cindy/awb-remote、maker-cc-manager 等）
│   └── …                      # 上游 Cindy 工程结构；包名仍多 @cindy/*
│
├── server/                    # 【Workbench Server】FastAPI 应用协议
│   ├── awb_server/            # 鉴权 / fs / session / cc-mgr / isolation / Admin API
│   ├── requirements.txt
│   └── smoke_*.py / test_*.py # Server 单测与 smoke
│
├── admin-ui/                  # 【Admin Web】React 源码
│   └── 构建产物 → server/awb_server/static/admin/   # 由 Server 挂 /admin/
│
├── control/                   # 【控制面 CLI】awbctl（建号 / token / workspace / doctor）
│
├── deploy/                    # 【部署底稿】
│   ├── config.example.toml    # 裸机/systemd 配置样例
│   ├── systemd/               # unit 样例
│   └── docker/                # lab Compose / Dockerfile / 隔离校验脚本
│
├── docs/                      # 【文档】术语、协议、runbook、ADR、隔离设计
│   ├── CONTEXT.md             # 术语表（Beatrice / Cindy / AWB）
│   ├── runbook-*.md           # 运维与联调手册
│   ├── protocol/              # RPC / 事件
│   └── adr/                   # 架构决策
│
├── scripts/                   # 【仓库级 smoke / e2e】（不进 Docker 镜像业务路径）
├── data/                      # 【本地运行数据】operators 文件树等（默认 gitignore）
└── generated-images/          # 品牌/素材导出工作区（非运行时依赖）
```

| 路径 | 干什么 | 谁在用 |
|---|---|---|
| `beatrice/` | 用户侧桌面客户端（导入连接包、聊天、文件树、审批） | 终端用户 / 桌面开发 |
| `server/` | 鉴权、工作区 FS、会话、cc-mgr、隔离、Admin API | 服务器 / 后端开发 |
| `admin-ui/` | 管理员建号、连接包、隔离 Doctor、用量 | 管理员 |
| `control/` | 无 UI 时的 CLI 供给（与 Admin 同库） | 运维 / 自动化 |
| `deploy/` | lab 与生产部署样例（Compose / TOML / systemd） | 运维 |
| `docs/` | 说明与 runbook；实现以代码为准 | 所有人 |
| `scripts/` | 一键 smoke、契约测试 | CI / 本地验收 |
| `data/` | 本机/容器挂载的 Personal Root 与运行态 | 运行时 |

**不要搞混：**

- 目录叫 `beatrice/`，产品窗口也叫 **Beatrice**；上游开源项目仍叫 **Cindy**。
- 包名 `@cindy/*` 是 monorepo 工程标识，**不是**要求用户改口叫 Cindy。
- `admin-ui/` 是管理端；用户日常用的是 `beatrice/` 桌面，不是这个 Web。

## 能力现状（2026-08）

| 能力 | 状态 |
|---|---|
| Token / Personal Root / workspace FS 沙箱 | 完成 |
| session / turn / demo + Claude runtime / SSE | 完成 |
| 产品聊天路径 cc-mgr + Beatrice AWB 接线 | 完成 |
| Admin Web 建号 / 连接包 / 用量 / 设置 | 完成 |
| **一账号一连接包**，可重复查看；换包=吊销旧 token | 完成 |
| 建号自动 **OS 用户 + 目录树 provision**（Linux） | 完成 |
| 限流 / 即时吊销 / 孤儿进程回收 | 完成 |
| 文件夹上传（zip 管道 + `fs_extract_archive`） | 完成 |
| 审计子系统（`audit_events` / 审计页） | **已移除** |
| 正式上线手册（HTTPS / 备份 / 验收） | 完成 |

## 快速开始（本机 lab）

```bash
# MySQL 8 需可用（默认 127.0.0.1 / awb / awbpass / awb）
export AWB_MYSQL_HOST=127.0.0.1 AWB_MYSQL_USER=awb AWB_MYSQL_PASSWORD=awbpass AWB_MYSQL_DATABASE=awb

pip install -r server/requirements.txt

# 推荐：Docker lab（含 MySQL + 隔离）
cp deploy/docker/.env.lab.example deploy/docker/.env.lab
# 编辑 ANTHROPIC_* / AWB_ADMIN_TOKEN
docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab up --build -d

# 或裸机
python control/awbctl.py --data-dir ./data operator create alice
cd server && python -m awb_server --data-dir ../data --port 8788
# Admin: http://127.0.0.1:8788/admin/
```

产品模式默认 **ON**（`AWB_PRODUCT_MODE=0` 关闭）。

### 自动化验收

```bash
bash scripts/smoke_mvp_all.sh
# Windows: pwsh scripts/smoke_mvp_all.ps1
# 期望最后一行: SMOKE_MVP_ALL_OK
```

分项 smoke（节选）：

```bash
python server/smoke_fs.py                      # SMOKE_FS_OK
python server/smoke_turn.py                    # SMOKE_TURN_OK
python scripts/smoke_admin_api.py              # SMOKE_ADMIN_API_OK
python scripts/smoke_awb_os_isolation.py       # 跨租户负例
python scripts/smoke_awb_hardening.py          # 限流/吊销/回收
node scripts/smoke_awb_profile_http.mjs        # SMOKE_AWB_PROFILE_OK
node scripts/smoke_awb_product_mode.mjs        # SMOKE_AWB_PRODUCT_MODE_OK
node scripts/e2e_desktop_dual_http.mjs         # E2E_DESKTOP_DUAL_HTTP_OK
```

### 启动 Beatrice 桌面

```bash
cd beatrice
AWB_PRODUCT_MODE=1 pnpm --filter desktop run dev
# 进程/产物名：Beatrice；userData 常见 BeatriceGlobal（global 区）
```

改 main/preload/IPC 后须杀进程再启（见 `AGENTS.md`），不要只靠 HMR。

## 文档索引

| 文档 | 内容 |
|---|---|
| [`docs/CONTEXT.md`](docs/CONTEXT.md) | 术语（Beatrice / Cindy / AWB） |
| [`docs/runbook-deploy-production.md`](docs/runbook-deploy-production.md) | **正式上线** |
| [`docs/runbook-server.md`](docs/runbook-server.md) | Server 安装 / 隔离 / 限流 |
| [`docs/runbook-admin-web.md`](docs/runbook-admin-web.md) | Admin 建号与连接包 |
| [`docs/runbook-beatrice.md`](docs/runbook-beatrice.md) | Beatrice 客户端接线 |
| [`docs/claude-isolation.md`](docs/claude-isolation.md) | Claude 用户态隔离期望 |
| [`docs/plan-operator-os-isolation.md`](docs/plan-operator-os-isolation.md) | OS 隔离落地说明 |
| [`docs/protocol/rpc-methods.md`](docs/protocol/rpc-methods.md) | RPC 一览 |
| [`deploy/docker/README.md`](deploy/docker/README.md) | Docker lab |
| [`docs/adr/0002-cindy-primary-base.md`](docs/adr/0002-cindy-primary-base.md) | ADR：以 Cindy 为 UI 底座 → 产品品牌 Beatrice |
| [`docs/adr/0003-app-protocol-not-ssh.md`](docs/adr/0003-app-protocol-not-ssh.md) | ADR：应用协议非 SSH |

规划底稿（历史）：[`docs/plan-cindy-primary.md`](docs/plan-cindy-primary.md)（文中「Cindy」多指底座仓；产品名已定为 Beatrice）。

## 运维速记

- **不要**随意 reissue token；重启 Server ≠ 重签连接包（见 `AGENTS.md`）
- 生产用独立 `.env.prod` + HTTPS，**禁止**直接搬 lab 弱口令
- Admin 建号默认：Linux 用户 + 目录树 + `default` 工作区 + 连接包
- 连接包可在账号详情 **重复查看**；「重新生成」会吊销旧 token
- 工作区文件写入属主为 operator uid，避免 Claude 写到错误 HOME
- 用户侧客户端名称：**Beatrice**；仓库/包命名里的 Cindy 是上游与工程标识
