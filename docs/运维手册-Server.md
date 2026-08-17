# Runbook — Beatrice Server

## Install

```bash
cd server
python -m venv ../.venv
# Windows: ..\.venv\Scripts\activate
source ../.venv/bin/activate
pip install -r requirements.txt
```

元数据依赖 **MySQL 8**（文件树仍在 `data_dir/operators/`）。

```bash
export AWB_MYSQL_HOST=127.0.0.1
export AWB_MYSQL_USER=awb
export AWB_MYSQL_PASSWORD=awbpass
export AWB_MYSQL_DATABASE=awb
# 或 AWB_MYSQL_DSN=mysql+pymysql://awb:awbpass@127.0.0.1:3306/awb
```

## Configure

```bash
cp deploy/config.example.toml deploy/config.toml
# edit admin_token, data_dir, host/port, mysql_*, isolation_*
```

常用环境变量：`AWB_ADMIN_TOKEN`、`AWB_PUBLIC_BASE_URL`、`AWB_ENGINE`、`AWB_CC_MGR_ENABLED`、`ANTHROPIC_*`、`AWB_ISOLATION_*`、`AWB_RATE_LIMIT_*`、`AWB_GITLAB_BASE_URL`、`AWB_GITLAB_PROJECT_PATH`、`AWB_GITLAB_TOKEN`。

GitLab 主仓反馈的日常配置走 Admin **设置 → 连接 → GitLab 反馈**（见 [`运维手册-Admin后台.md`](运维手册-Admin后台.md)）。env 只是库里没配时的兜底。迁内网改 `gitlab.base_url`（或对应 env），客户端不用动。

## Provision operators

优先 **Admin Web**（见 [`运维手册-Admin后台.md`](运维手册-Admin后台.md)）。CLI：

```bash
# from repo root
python control/awbctl.py --data-dir ./data operator create alice --display-name Alice
# Linux 隔离主机：建号可带 OS 用户
python control/awbctl.py --data-dir ./data operator create bob --os-user --unix-uid 30002
python control/awbctl.py --data-dir ./data operator ensure-os alice --unix-uid 30001
python control/awbctl.py --data-dir ./data operator doctor alice

python control/awbctl.py --data-dir ./data token issue --operator alice --profile --server-url http://127.0.0.1:8788
# 输出含 client_profile；无故不要反复 issue
```

## Start server

```bash
cd server
python -m awb_server --data-dir ../data --admin-token 'your-admin' --port 8788
```

Docker lab / 生产：见 [`../deploy/docker/README.md`](../deploy/docker/README.md)、[`部署手册-生产上线.md`](部署手册-生产上线.md)。

## Smoke

```bash
cd server
python smoke_fs.py     # SMOKE_FS_OK
python smoke_turn.py   # SMOKE_TURN_OK (forces AWB_ENGINE=demo)
python smoke_stream.py # stream-json → SSE
```

一键：`bash scripts/smoke_mvp_all.sh` → `SMOKE_MVP_ALL_OK`。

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

产品聊天主路径是 **cc-mgr**（Beatrice 桌面 AWB 会话），不是手工 `turn_start`；`turn_*` / `session_compact` 是 LEGACY TurnRuntime，只用于契约与 demo。

## Revoke token

```bash
python control/awbctl.py --data-dir ./data token list --operator alice
python control/awbctl.py --data-dir ./data token revoke --token-id tok_...
	# 或 Admin：账号详情 → 重置密码（吊销该账号全部会话）
```

## Logs / data

| 存储 | 内容 |
|---|---|
| MySQL | operators / tokens / workspaces / sessions / turns / claims / platform_settings |
| `$data_dir/operators/<name>/` | `home/`、`workspaces/`、`state/`（cc-mgr socket/log） |
| Admin Web | `http://host:8788/admin/` |

> 审计子系统（`audit_events` 表与 JSONL 镜像）**已移除**，不要再按旧文档找审计页。

## OS 隔离（per-operator Linux 用户）

服务器以 root 运行（自动供给模型），AWB 自动创建每个 Operator 的 Linux 用户、chown 目录树并以该 uid spawn cc-mgr/claude。管理员无需手动 `useradd`。

```bash
python control/awbctl.py --data-dir ./data operator create alice --os-user --unix-uid 30001
python control/awbctl.py --data-dir ./data operator ensure-os alice --unix-uid 30001
python control/awbctl.py --data-dir ./data operator doctor alice
```

Web：`/admin/` → 账号详情 → **隔离**。

配置（`deploy/config.example.toml` / 环境变量）：

| 项 | 默认 | 说明 |
|---|---|---|
| `AWB_ISOLATION_ENABLED` | `true`（Linux） | 总开关；Windows 强制 off |
| `AWB_ISOLATION_MODE` / `isolation_default_mode` | `os_user_sandbox` | `off` / `os_user` / `os_user_sandbox` |
| `AWB_ISOLATION_USER_PREFIX` | `awb_` | Linux 用户名前缀 |
| `AWB_ISOLATION_SPAWN` | `auto` | `setuid` / `runuser` / `sudo` / `none` |
| sandbox | `auto` / bwrap | Docker lab 常用 `os_user_sandbox` + bwrap |

Docker lab：`AWB_ISOLATION_USERS="alice:30001,bob:30002"` 可种子账号。

隔离不变量（详见 [`隔离说明.md`](隔离说明.md)）：

- 不同 Operator 使用不同 Linux uid；目录 0700、属主为对应 uid
- cc-mgr/claude 以 Operator uid spawn；socket/log 在 `state/`
- 子进程环境只含白名单 + 引擎认证相关注入，不含 DB/admin 凭证
- API 层 `operator_id` 全链路校验；symlink / 特殊文件 / zip-slip 拒绝
- 隔离失败 fail closed，不退回共享 uid
- 导入/写入工作区文件 chown 为 operator，避免 Claude 写到错误 `$HOME`

验证：

```bash
python scripts/smoke_awb_os_isolation.py
# 容器内
docker exec -it awb-server bash /opt/awb/deploy/docker/verify_isolation.sh
```

## Hardening

| 能力 | 说明 |
|---|---|
| 限流 | 默认开启，每 operator 120 req / 60s；超限 HTTP 429 `rate_limited`。`AWB_RATE_LIMIT_ENABLED=false` 可关 |
| 即时吊销 | `awbctl token revoke` / Admin 重置密码后 denylist + DB；下一请求 401 |
| 孤儿进程 | 后台按 `orphan_max_age_sec` 杀未结束 Claude CLI；`GET /admin/processes`、`POST /admin/reap` |
| 审计 | **已移除**（不再写 `audit_events` / 审计页） |

```bash
python scripts/smoke_awb_hardening.py   # SMOKE_AWB_HARDENING_OK
```

## 相关

- 正式上线：[`部署手册-生产上线.md`](部署手册-生产上线.md)
- Admin：[`运维手册-Admin后台.md`](运维手册-Admin后台.md)
- 客户端：[`使用手册-Beatrice客户端.md`](使用手册-Beatrice客户端.md)
