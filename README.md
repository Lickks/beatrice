# Agent Workbench (AWB)

小团队共享 Linux 上的 **Claude Code** 工作台：桌面客户端 **Beatrice** 导入连接包，经应用协议连接 Server；Server 管理每人独立工作区与 Claude 进程。

| 层 | 选型 |
|---|---|
| 桌面客户端 | **Beatrice**（本产品名）— 基于开源 [Cindy](https://github.com/makecindy/cindy) 整仓 fork（`client/`），产品默认裁剪 |
| 远程 | **应用协议**（HTTP/WS + Access Token），对齐历史 agentim，**不是 SSH 主路径** |
| 引擎 | 服务器 Claude Code；产品聊天走 **cc-mgr**（Node Claude SDK WebSocket） |
| 供给 | Admin Web `/admin/` + `awbctl`：账号 / Token / 连接包 / 隔离；元数据 **MySQL** |
| 隔离 | 每 Operator 独立 Linux uid + HOME/workspace/state；可选 bwrap 沙箱 |

### 命名

| 名称 | 含义 |
|---|---|
| **Beatrice** | 对用户展示的桌面客户端 / 产品品牌（`productName`、`BRAND_NAME`） |
| **Cindy** | 上游开源项目与 monorepo 底座；包名仍多 `@cindy/*`，代码路径 `client/` |
| **AWB / Workbench** | Server + Admin + 协议 + 供给；Beatrice 的远程工作台形态 |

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

## 目录

```text
server/      # Workbench Server（FastAPI + MySQL + cc-mgr 托管）
admin-ui/    # Admin Web 源码（构建进 server/awb_server/static/admin）
control/     # awbctl CLI
client/      # Beatrice 桌面（Cindy monorepo fork）
docs/        # 术语、协议、runbook、ADR、隔离设计
deploy/      # TOML / systemd / Docker lab 与生产底稿
scripts/     # smoke / e2e
```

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
cd client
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
| [`docs/runbook-client.md`](docs/runbook-client.md) | Beatrice 客户端接线 |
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
