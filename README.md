# Agent Workbench

多人共享 Linux 上的 Claude Code 工作台。

| 层 | 选型 |
|---|---|
| 桌面客户端 | [Cindy](https://github.com/makecindy/cindy) fork |
| 远程 | **应用协议**（HTTP/WS + Access Token），对齐历史 agentim，**不是 SSH 主路径** |
| 引擎 | 服务器上的 Claude Code |
| 供给 | Admin Web `/admin/` + `awbctl`：Operator / Token / 连接包；元数据 **MySQL** |

## 文档

- 现行计划：[`docs/plan-cindy-primary.md`](docs/plan-cindy-primary.md)  
- 术语：[`docs/CONTEXT.md`](docs/CONTEXT.md)  
- [ADR-0002 Cindy 底座](docs/adr/0002-cindy-primary-base.md)  
- [ADR-0003 应用协议非 SSH](docs/adr/0003-app-protocol-not-ssh.md)

## 目标目录

```text
server/    # Workbench Server
control/   # awbctl
client/    # Cindy fork
docs/
deploy/
```

## 状态

- Phase 0：文档与仓骨架 — 完成  
- Phase 1：Server + awbctl + FS/token 隔离 — 完成（`SMOKE_FS_OK`）  
- Phase 2：session/turn + demo/Claude runtime + SSE — 完成（`SMOKE_TURN_OK`）  
- Phase 3：Cindy AWB 连接 + 聊天/文件树/审批深接线 — **自动化验收绿**  
- Phase 4：产品默认裁剪（Skip 云硬门 / 藏 Codex·Pi 主入口 / 藏 IM·计费）— **代码+smoke 完成**；真机 UI 点验见 runbook  
- Phase 5：限流 / 审计 / 即时吊销 / 孤儿进程回收 — **smoke 完成**；OS ACL、`/term`、上游 rebase 后续  

```bash
# MySQL 8 需可用（默认 127.0.0.1 / awb / awbpass / awb）
export AWB_MYSQL_HOST=127.0.0.1 AWB_MYSQL_USER=awb AWB_MYSQL_PASSWORD=awbpass AWB_MYSQL_DATABASE=awb
pip install -r server/requirements.txt
python server/smoke_fs.py                      # SMOKE_FS_OK
python server/smoke_turn.py                    # SMOKE_TURN_OK
python scripts/smoke_admin_api.py              # SMOKE_ADMIN_API_OK
node scripts/smoke_awb_profile_http.mjs        # SMOKE_AWB_PROFILE_OK
node scripts/smoke_awb_bridge_logic.mjs        # SMOKE_AWB_BRIDGE_OK
node scripts/smoke_awb_chat_fs_contract.mjs    # SMOKE_AWB_CHAT_FS_OK
node scripts/smoke_awb_approval_contract.mjs   # SMOKE_AWB_APPROVAL_OK
python scripts/smoke_awb_alice_bob.py          # SMOKE_AWB_DUAL_OK
node scripts/smoke_awb_product_mode.mjs        # SMOKE_AWB_PRODUCT_MODE_OK
python scripts/smoke_awb_hardening.py          # SMOKE_AWB_HARDENING_OK
python control/awbctl.py --data-dir ./data operator create alice
cd server && python -m awb_server --data-dir ../data --port 8788
# Admin: http://127.0.0.1:8788/admin/
```

产品模式默认 **ON**（`AWB_PRODUCT_MODE=0` 关闭）。  
Electron / ABI / 双人：[`docs/runbook-electron-dual.md`](docs/runbook-electron-dual.md)  
GUI 点验清单：[`docs/runbook-dual-acceptance.md`](docs/runbook-dual-acceptance.md)  

```bash
# 桌面路径双人（对 live Server，无需点 UI）
node scripts/e2e_desktop_dual_http.mjs   # E2E_DESKTOP_DUAL_HTTP_OK
```

一键自动化验收：

```bash
bash scripts/smoke_mvp_all.sh
# Windows: pwsh scripts/smoke_mvp_all.ps1
# 期望最后一行: SMOKE_MVP_ALL_OK
```

详见 [`docs/runbook-server.md`](docs/runbook-server.md)。
