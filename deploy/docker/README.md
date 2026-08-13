# Docker lab — AWB Server + tmux + **real Claude Code**

Product Linux shape (agentim-style carrier):

```text
Cindy / curl  --Token-->  AWB Server (Linux container)
                              │
                              ├─ session → tmux new-session -s awb-<sess> -c <workspace>
                              └─ turn    → send-keys inside tmux:
                                           claude -p "..." --output-format stream-json
                                           (stdout tailed live → SSE text deltas)
                                           (ANTHROPIC_BASE_URL → your gateway)

Multi-user model (unchanged):
  each AWB session ⇔ one long-lived tmux session ⇔ one Claude conversation (resume_id)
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

## Smoke

```bash
python scripts/smoke_awb_tmux_docker.py
# SMOKE_AWB_TMUX_DOCKER_OK
```

## Inspect

```bash
docker exec -it awb-server-tmux tmux ls
docker exec -it awb-server-tmux claude --version
docker exec -it awb-server-tmux env | grep ANTHROPIC
docker exec -it awb-server-tmux tmux capture-pane -t awb-sess_xxx -p | tail
```

## Env

| var | meaning |
|---|---|
| `AWB_ENGINE=claude-tmux` | product carrier |
| `ANTHROPIC_BASE_URL` | e.g. `http://10.0.9.221:3000` (gateway root; Claude Code appends `/v1/...`) |
| `ANTHROPIC_API_KEY` | gateway key |
| `ANTHROPIC_MODEL` | e.g. `deepseek-v4-flash` |

If the gateway is OpenAI-only (no Anthropic messages), put a **cc-switch / anthropic-compat** proxy as `ANTHROPIC_BASE_URL`. Current lab gateway already answers `/v1/messages`.
