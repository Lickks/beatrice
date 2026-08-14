# deploy/

| 路径 | 用途 |
|---|---|
| `config.example.toml` | 裸机/systemd：复制为 `config.toml` |
| `systemd/awb-server.service` | Linux unit 样例 |
| `docker/` | **lab** 与生产可复用的 Compose / Dockerfile / `verify_isolation.sh` |

## 文档

| 场景 | 文档 |
|---|---|
| **正式上线** | [`docs/runbook-deploy-production.md`](../docs/runbook-deploy-production.md) |
| Server 运维 / 隔离 / 限流 | [`docs/runbook-server.md`](../docs/runbook-server.md) |
| Admin 建号与连接包 | [`docs/runbook-admin-web.md`](../docs/runbook-admin-web.md) |
| Beatrice 客户端 | [`docs/runbook-beatrice.md`](../docs/runbook-beatrice.md) |
| 本机 Docker lab | [`docker/README.md`](docker/README.md) |
| 文档总索引 | [`docs/README.md`](../docs/README.md) |

```bash
# lab
docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab up --build -d

# 生产：独立 .env.prod + HTTPS + 备份 + Admin 建号验收
# 见 docs/runbook-deploy-production.md
```
