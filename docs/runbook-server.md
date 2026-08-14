# Runbook — Workbench Server

## Install

```bash
cd server
python -m venv ../.venv
# Windows: ..\.venv\Scripts\activate
source ../.venv/bin/activate
pip install -r requirements.txt
```

## Configure

```bash
cp deploy/config.example.toml deploy/config.toml
# edit admin_token, data_dir, host/port
```

## Provision operators

```bash
# from repo root
python control/awbctl.py --data-dir ./data operator create alice --display-name Alice
python control/awbctl.py --data-dir ./data operator create bob --display-name Bob
python control/awbctl.py --data-dir ./data token issue --operator alice --profile --server-url http://127.0.0.1:8788
# save access_token from JSON (shown once)
```

## Start server

```bash
cd server
python -m awb_server --data-dir ../data --admin-token 'your-admin' --port 8788
```

## Smoke

```bash
cd server
python smoke_fs.py     # SMOKE_FS_OK
python smoke_turn.py   # SMOKE_TURN_OK (forces AWB_ENGINE=demo)
```

### Manual turn (demo)

```bash
# with server running and alice token
curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"method":"workspace_create","params":{"name":"demo"}}' http://127.0.0.1:8788/rpc
curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"method":"session_create","params":{"workspace":"demo"}}' http://127.0.0.1:8788/rpc
# use session id from result:
curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"method":"turn_start","params":{"session_id":"sess_...","message":"WRITE hi.txt <<<\nhi\n>>>"}}' \
  http://127.0.0.1:8788/rpc
```

## Revoke token

```bash
python control/awbctl.py --data-dir ./data token list --operator alice
python control/awbctl.py --data-dir ./data token revoke --token-id tok_...
```

## Logs / data

- **MySQL**：账号 / token / workspace 元数据 / session / turn / claims / audit_events  
  （`AWB_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE` 或 `AWB_MYSQL_DSN`）
- Files: `$data_dir/operators/<name>/workspaces/<ws>/`
- Audit：主存 MySQL `audit_events`；仍可选镜像 `$data_dir/audit.jsonl`
- Admin Web：`http://host:8788/admin/`（见 [`runbook-admin-web.md`](runbook-admin-web.md)）

## OS 隔离（per-operator Linux 用户）

服务器以 root 运行（自动供给模型），AWB 自动创建每个 Operator 的 Linux 用户、chown 目录树并以该 uid spawn cc-mgr/claude。管理员无需手动 `useradd`。

```bash
# 创建绑定 Linux 用户的 operator（自动 useradd + chown 树 + doctor）
python control/awbctl.py --data-dir ./data operator create alice --os-user --unix-uid 30001
# 已有 operator 补 OS 绑定（upsert，幂等）
python control/awbctl.py --data-dir ./data operator ensure-os alice --unix-uid 30001
# 检查隔离健康（Doctor）
python control/awbctl.py --data-dir ./data operator doctor alice
```

Web 管理端：`/admin/` → Operator 详情 → **隔离** Tab，可绑定 unix 用户、运行 Doctor、修复目录权限、停用/恢复/归档。

配置（`deploy/config.example.toml` / 环境变量）：

| 项 | 默认 | 说明 |
|---|---|---|
| `AWB_ISOLATION_ENABLED` | `true`（Linux） | 总开关；Windows 强制 off |
| `AWB_ISOLATION_MODE` | `os_user` | `off` / `os_user` / `os_user_sandbox` |
| `AWB_ISOLATION_USER_PREFIX` | `awb_` | Linux 用户名前缀 |
| `AWB_ISOLATION_SPAWN` | `auto` | `setuid` / `runuser` / `sudo` / `none` |

Docker lab：`AWB_ISOLATION_USERS="alice:30001,bob:30002"` 自动创建 `awb_alice`/`awb_bob`。

隔离不变量（详见 [`plan-operator-os-isolation.md`](plan-operator-os-isolation.md)）：

- 不同 Operator 使用不同 Linux uid；目录 0700、属主为对应 uid
- cc-mgr/claude 以 Operator uid spawn；socket/log 在 `state/ccmgr/`
- 子进程环境只含白名单 + `ANTHROPIC_*`，不含 DB/admin 凭证
- API 层 `operator_id` 全链路校验；symlink/特殊文件/zip-slip 拒绝
- 隔离失败 fail closed，不退回共享 uid

验证：`python scripts/smoke_awb_os_isolation.py`（跨租户负例）+ 容器脚本 `deploy/docker/verify_isolation.sh`。

## Hardening (Phase 5)

| 能力 | 说明 |
|---|---|
| 限流 | 默认开启，每 operator 120 req / 60s；超限 HTTP 429 `rate_limited`。设置 `AWB_RATE_LIMIT_ENABLED=false`（或 TOML `rate_limit_enabled = false`）可关闭限流，认证与 token 吊销仍生效 |
| 审计 | RPC / 限流 / orphan reap / 管理动作写入 MySQL `audit_events`（并镜像 JSONL） |
| 即时吊销 | `awbctl token revoke` / Admin Web 吊销后 denylist + DB；下一请求 401 |
| 孤儿进程 | 后台按 `orphan_max_age_sec` 杀未结束 Claude CLI；admin：`GET /admin/processes`、`POST /admin/reap` |

```bash
python scripts/smoke_awb_hardening.py   # SMOKE_AWB_HARDENING_OK
```
