# Docker lab — AWB Server + **cc-mgr** + Claude Code

Product Linux shape:

```text
Cindy / curl  --Token-->  AWB Server (Linux container)
                              │
                              ├─ product chat → cc-mgr (Node Claude SDK WebSocket)
                              └─ helpers      → TurnRuntime demo / direct claude
                                                 (session_compact 等，非产品 carrier)

Multi-user model:
  each AWB session ⇔ one Claude conversation (resume_id via cc-mgr / Server row)
```

## Secrets

```bash
cp deploy/docker/.env.lab.example deploy/docker/.env.lab
# edit ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY / ANTHROPIC_MODEL
```

`.env.lab` is gitignored via `.env.*`.

## Up

```bash
# free RAM first on 16GB hosts (Docker + build needs headroom)
docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab up --build -d
docker compose -f deploy/docker/docker-compose.yml ps
curl -s http://127.0.0.1:8788/health
```

## Inspect

```bash
docker exec -it awb-server claude --version
docker exec -it awb-server env | grep ANTHROPIC
docker exec -it awb-server curl -fsS http://127.0.0.1:8788/health
```

## Env

| var | meaning |
|---|---|
| `AWB_ENGINE=demo` | TurnRuntime helper default（产品聊天走 cc-mgr） |
| `AWB_CC_MGR_ENABLED=true` | 启动 cc-mgr daemon |
| `ANTHROPIC_BASE_URL` | e.g. `http://10.0.9.221:3000`（gateway root；Claude Code 会拼 `/v1/...`） |
| `ANTHROPIC_API_KEY` | gateway key |
| `ANTHROPIC_MODEL` | e.g. `deepseek-v4-flash` |

If the gateway is OpenAI-only (no Anthropic messages), put a **cc-switch / anthropic-compat** proxy as `ANTHROPIC_BASE_URL`. Current lab gateway already answers `/v1/messages`.
