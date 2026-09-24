# Beatrice

小团队共享 Linux 上的 **Claude Code** 工作台：桌面客户端 **Beatrice** 经应用协议连接 Server；Server 管理每人独立工作区与 Claude 进程。

| 层 | 选型 |
|---|---|
| 桌面客户端 | **Beatrice** — 基于开源 [Cindy](https://github.com/makecindy/cindy) 桌面 fork（`client/`），产品默认裁剪，不含 Android / iOS |
| 远程 | **应用协议**（HTTP/WS + Control session / 短期 Node token），**不是 SSH 主路径** |
| 引擎 | 服务器 Claude Code；产品聊天走 **cc-mgr**（Node Claude SDK WebSocket） |
| 供给 | Control Plane Admin Web `/admin/` + `awbctl`：账号 / 节点 / 隔离；元数据 **MySQL** |
| 隔离 | 每 Operator 独立 Linux uid + HOME/workspace/state；可选 bwrap 沙箱 |

### 命名

| 名称 | 含义 |
|---|---|
| **Beatrice** | 对用户展示的桌面客户端 / 产品品牌（`productName`、`BRAND_NAME`） |
| **Cindy** | 上游开源项目；包名仍多 `@cindy/*`，桌面代码在 `client/` |
| **AWB / Workbench** | Server + Admin + 协议 + 供给；Beatrice 的远程工作台形态 |

### 底座版本（Cindy）

桌面工程 `client/` 来自 [makecindy/cindy](https://github.com/makecindy/cindy) 的桌面 fork，**不是**从零写的客户端。本仓是单一仓库，不再用 git submodule。

| 项 | 值 |
|---|---|
| 上游仓库 | [github.com/makecindy/cindy](https://github.com/makecindy/cindy) |
| 对齐的官方 tag | **[v0.1.44](https://github.com/makecindy/cindy/releases/tag/v0.1.44)**（2026-08-11） |
| fork 点（上游 `main`） | `764d0b942`（2026-08-12，即 `v0.1.45-8`） |
| 已挑合的上游改动 | A/B/C 档共 136 条 PR（截至上游 `351cf5bd4` / 2026-08-26）；codex 引擎线另按文件追平到 `v0.1.66`（`57a266872` / 2026-08-27） |
| 桌面目录 | `client/`（产品改动直接落在本仓） |
| 不包含 | Cindy 的 Android / iOS（已从本仓移除） |

说明：

- Cindy 另有一个更早的 `v1.0.0` tag（2026-07-25），**不是**本仓底座。当前线以 **v0.1.44** 为准。
- 上游更新**按需挑选**合入 `client/`，不要整仓快进 Cindy `main`。接入流程与基线更新记录见 [docs/guides/Cindy上游接入手册.md](docs/guides/Cindy上游接入手册.md)。

## 架构

```text
Beatrice 桌面 ──HTTPS──► Control Plane ──► Execution Node
       │                     │                    │
       └─ Control session    ├─ MySQL（账号 / 节点 / 归属）
                             └─ 短期 Node token   ├─ MySQL（会话元数据）
                                                  ├─ /data/operators/<user>/
                                                  └─ per-operator cc-mgr + Claude Code
```

- 登录链：账号密码换取 Control session、归属节点地址和短期 Node access token
- 产品会话：`remoteHostId === 'awb'`，模型目录来自 Server catalog
- 文件树 / 上传下载 / 审批：走 Server `fs_*` / SSE，不走 SSH

## 仓库目录结构

```text
beatrice/                      # 本仓：Beatrice 桌面 + Server + Admin
├── README.md                  # 产品总览、目录、快速开始、文档索引
├── AGENTS.md                  # 给 coding agent / 协作者的工作区硬约定
├── CHANGELOG.md               # 每版发了什么、截止 commit、产物与 SHA256（只给开发对账）
│
├── client/                    # 【桌面客户端】Cindy 桌面 fork（不含 Android / iOS）
│   ├── apps/desktop/          # Electron 主进程 + preload + renderer
│   ├── packages/              # monorepo 包（maker-core、maker-cc-manager 等）
│   └── …                      # 上游 Cindy 工程结构；包名仍多 @cindy/*
│
├── server/                    # 【Beatrice Server】FastAPI 应用协议
│   ├── control-plane/         # 控制面：前端 + 后端
│   │   ├── frontend/          #   Admin Web（React），构建产物 → awb_cp/static/admin/
│   │   └── awb_cp/            #   后端包：登录、节点归属、控制面库、客户端发版
│   ├── execution-node/        # 执行节点：只有后端
│   │   ├── awb_node/          #   后端包：RPC、工作区、会话、git、MCP 工具
│   │   └── cli/               #   awbctl 应急 CLI
│   ├── shared/awb_common/     # 两个角色都加载：配置、鉴权、节点库、隔离、配额、引擎
│   ├── tests/                 # Server 全部 Python 用例 + smoke_fs
│   └── requirements.txt
│
├── deploy/                    # 【部署底稿】
│   ├── config.example.toml    # 本地开发配置样例（生产走 Docker + 环境变量）
│   ├── systemd/               # 宿主 AppArmor 守护 unit（beatrice-apparmor-guard，供 Docker 生产用）
│   ├── production/            # 生产离线交付模板（应用镜像 / 数据库 SQL）
│   └── docker/                # lab Compose / Dockerfile / 隔离校验脚本
│
├── docs/                      # 【文档】规范、手册、在办方案、发版、ADR
│   ├── guides/                # 给 AI 读的：规范（隔离不变量、隐藏清单）+ 现状（架构、术语、RPC）+ 内部手册
│   ├── ops/                   # 部署手册（随发布包外发给运维，唯一有仓外读者的文档）
│   ├── plans/                 # 在办方案与建设清单，做完即删
│   ├── release/               # 发版说明 / 各版本公告 JSON
│   └── adr/                   # 架构决策
│
├── scripts/                   # 【仓库级脚本】（不进 Docker 镜像业务路径）
│   ├── smoke/                 # smoke / e2e，smoke_mvp_all 是总闸
│   ├── migrate/               # 一次性数据迁移，默认 dry-run
│   └── upstream_gate.py       # Cindy 上游接入落点门禁
├── data/                      # 【本地运行数据】operators 文件树等（默认 gitignore）
└── assets/brand/              # 品牌/素材导出工作区（非运行时依赖）
```

| 路径 | 干什么 | 谁在用 |
|---|---|---|
| `client/` | 用户侧桌面客户端（账号登录、聊天、文件树、审批） | 终端用户 / 桌面开发 |
| `server/` | 鉴权、工作区 FS、会话、cc-mgr、隔离、Admin API | 服务器 / 后端开发 |
| `server/control-plane/` | 控制面：Admin Web 前端 + 后端（建号、节点归属、隔离 Doctor、用量） | 管理员 |
| `server/execution-node/` | 执行节点：跑 Claude 的后端 + `awbctl` 应急 CLI | 运维 / 自动化 |
| `server/shared/` | 两个角色都加载的公共后端代码 | 后端开发 |
| `deploy/` | lab 与生产部署样例（Compose / TOML / 宿主 AppArmor 守护 unit） | 运维 |
| `docs/` | 说明与 runbook；实现以代码为准 | 所有人 |
| `scripts/` | 一键 smoke、契约测试 | CI / 本地验收 |
| `data/` | 本机/容器挂载的 Personal Root 与运行态 | 运行时 |

**不要搞混：**

- 产品窗口叫 **Beatrice**；桌面代码在 `client/`。上游开源项目仍叫 **Cindy**。
- 包名 `@cindy/*` 是 monorepo 工程标识，**不是**要求用户改口叫 Cindy。
- `server/control-plane/frontend/` 是管理端；用户日常用的是 `client/` 桌面，不是这个 Web。

## 能力现状（2026-08）

| 能力 | 状态 |
|---|---|
| Control session / 短期 Node token / Personal Root / workspace FS 沙箱 | 完成 |
| session / turn / demo + Claude runtime / SSE | 完成 |
| 产品聊天路径 cc-mgr + Beatrice AWB 接线 | 完成 |
| Control Plane Admin Web 建号 / 节点归属 / 用量 / 设置 | 完成 |
| 账号密码登录、Node token 刷新与登出 | 完成 |
| 建号自动 **OS 用户 + 目录树 provision**（Linux） | 完成 |
| 即时吊销 / 孤儿进程回收 | 完成 |
| 文件夹上传（zip 管道 + `fs_extract_archive`） | 完成 |
| 审计子系统（`audit_events` / 审计页） | **已移除** |
| 正式上线交付（CP/Node 镜像 / 数据库 SQL / HTTP CP） | 完成 |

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
python server/execution-node/cli/awbctl.py --data-dir ./data operator create alice
cd server && PYTHONPATH=shared:control-plane python -m awb_cp --data-dir ../data --port 8788
# Admin: http://127.0.0.1:8788/admin/
```

产品模式默认 **ON**（`AWB_PRODUCT_MODE=0` 关闭）。

### 自动化验收

```bash
bash scripts/smoke/smoke_mvp_all.sh
# Windows: pwsh scripts/smoke/smoke_mvp_all.ps1
# 期望最后一行: SMOKE_MVP_ALL_OK
```

分项 smoke（节选）：

```bash
python server/tests/smoke_fs.py                      # SMOKE_FS_OK
python scripts/smoke/smoke_admin_api.py              # SMOKE_ADMIN_API_OK
python scripts/smoke/smoke_awb_hardening.py          # 吊销/回收
node scripts/smoke/smoke_awb_product_mode.mjs        # SMOKE_AWB_PRODUCT_MODE_OK
```

### 启动 Beatrice 桌面

```bash
cd beatrice
AWB_PRODUCT_MODE=1 bun run --filter desktop dev
# 进程/产物名：Beatrice；userData 常见 BeatriceGlobal（global 区）
```

改 main/preload/IPC 后须杀进程再启（见 `AGENTS.md`），不要只靠 HMR。

## 文档索引

| 文档 | 内容 |
|---|---|
| [`docs/guides/术语表.md`](docs/guides/术语表.md) | 术语（Beatrice / Cindy / AWB） |
| [`docs/ops/部署手册-生产总览.md`](docs/ops/部署手册-生产总览.md) | **正式上线**（CP / Node 分册见其链接） |
| [`docs/release/发版说明.md`](docs/release/发版说明.md) | 服务端离线包 / 客户端安装包与热更新 / 管理端发布 |
| [`docs/guides/开发手册-本地启动.md`](docs/guides/开发手册-本地启动.md) | 本地拉起 Server + 桌面客户端做开发验证 |
| [`docs/guides/多节点统一管理架构.md`](docs/guides/多节点统一管理架构.md) | CP / Node 职责、账号与节点、凭证、数据归属 |
| [`docs/guides/RPC方法.md`](docs/guides/RPC方法.md) | RPC 一览 |
| [`server/execution-node/cli/README.md`](server/execution-node/cli/README.md) | `awbctl` 节点应急 CLI |
| [`deploy/docker/README.md`](deploy/docker/README.md) | Docker lab |
| [`docs/adr/0002-Cindy底座主路径.md`](docs/adr/0002-Cindy底座主路径.md) | ADR：以 Cindy 为 UI 底座 → 产品品牌 Beatrice |
| [`docs/adr/0003-应用协议非SSH.md`](docs/adr/0003-应用协议非SSH.md) | ADR：应用协议非 SSH |
| [`docs/adr/0004-beatrice-ssh-tool.md`](docs/adr/0004-beatrice-ssh-tool.md) | ADR：beatrice_ssh 按用户隔离的 SSH 工具 |

## 运维速记

- 生产使用离线应用镜像包；CP 正式地址为 `http://beatrice.bgintech.local`，由宿主 Nginx 监听 80 并反代到 `127.0.0.1:8788`
- 生产使用现场共享 MySQL；首次执行 `sql/init-databases.sql` 建库建账号，再用 `init-schema-*.sql` 建表
- 客户端以账号密码登录；Control session 负责刷新短期 Node token 和登出
- 工作区文件写入属主为 operator uid，避免 Claude 写到错误 HOME
- 用户侧客户端名称：**Beatrice**；仓库/包命名里的 Cindy 是上游与工程标识
