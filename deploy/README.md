# deploy/

- `config.example.toml` — copy to `config.toml`（裸机/systemd 用）
- `systemd/awb-server.service` — Linux unit 样例
- `docker/` — **开发 lab** 与生产可复用的 Compose 底稿（生产请用独立 `.env.prod`）

## 文档

| 场景 | 文档 |
|---|---|
| **正式上线** | [`docs/runbook-deploy-production.md`](../docs/runbook-deploy-production.md) |
| Server 运维细节 | [`docs/runbook-server.md`](../docs/runbook-server.md) |
| Admin 建号 | [`docs/runbook-admin-web.md`](../docs/runbook-admin-web.md) |
| 本机 Docker lab | [`docker/README.md`](docker/README.md) |

> lab：`docker compose ... --env-file deploy/docker/.env.lab up --build -d`  
> 生产：换生产 env + HTTPS + 备份 + 验收，见上线手册。
