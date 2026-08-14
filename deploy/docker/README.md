# Docker lab — AWB Server + **cc-mgr** + Claude Code

本目录是 **开发 / 联调 lab**。正式上线见 [`../../docs/runbook-deploy-production.md`](../../docs/runbook-deploy-production.md)（独立 `.env.prod` + HTTPS + 备份）。

## Shape

```text
Beatrice / curl  --Token-->  AWB Server (Linux container)
                              │
                              ├─ product chat → per-operator cc-mgr (Node Claude SDK)
                              ├─ helpers      → TurnRuntime demo / direct claude
                              ├─ MySQL        → 账号 / token / 会话元数据
                              └─ /data/operators/<op>/ → home + workspaces + state
                                 （隔离：独立 uid + 可选 bwrap）
```

- Admin：`http://127.0.0.1:8788/admin/`（`AWB_ADMIN_TOKEN`）
- 建号默认签发连接包；可重复查看，勿狂签 token

## Secrets

```bash
cp deploy/docker/.env.lab.example deploy/docker/.env.lab
# edit ANTHROPIC_* / AWB_ADMIN_TOKEN / MySQL 密码等
```

`.env.lab` 被 gitignore（`.env.*`）。

## Up

```bash
# 16GB 内存机器建议先留出 Docker 构建空间
docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab up --build -d
docker compose -f deploy/docker/docker-compose.yml ps
curl -s http://127.0.0.1:8788/health
```

## Inspect

```bash
docker exec -it awb-server claude --version
docker exec -it awb-server env | grep ANTHROPIC
docker exec -it awb-server curl -fsS http://127.0.0.1:8788/health
docker exec -it awb-server bash /opt/awb/deploy/docker/verify_isolation.sh
```

## Env（节选）

| var | meaning |
|---|---|
| `AWB_ENGINE=demo` | TurnRuntime 辅助默认（产品聊天走 cc-mgr） |
| `AWB_CC_MGR_ENABLED=true` | 启用 cc-mgr 托管 |
| `AWB_PUBLIC_BASE_URL` | 写入连接包的地址（lab 常用 `http://127.0.0.1:8788`） |
| `AWB_ISOLATION_*` | 隔离开关/模式/用户前缀；lab 常 `os_user_sandbox` + bwrap |
| `AWB_ISOLATION_USERS` | 可选种子 `alice:30001,bob:30002`（仅 lab） |
| `ANTHROPIC_BASE_URL` | 网关根；Claude Code 会拼 `/v1/...` |
| `ANTHROPIC_API_KEY` | 网关 key |
| `ANTHROPIC_MODEL` | 如 `deepseek-v4-flash` |

若网关只有 OpenAI 形态，需前面再挂 **Anthropic messages 兼容** 代理再填 `ANTHROPIC_BASE_URL`。

## 注意

- lab 与本机裸跑 **不要抢同一 8788 还共用 token 文件**
- 生产 **禁止**直接用 `.env.lab` 弱口令
- 端口/卷/生产 override 说明见上线手册
