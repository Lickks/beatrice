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
