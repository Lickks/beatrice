# server/

Workbench Server — FastAPI application protocol (HTTP + Bearer token).

## Quick start

```bash
pip install -r requirements.txt
python -m awb_server --data-dir ../data --port 8788
```

## Smoke

```bash
python smoke_fs.py         # SMOKE_FS_OK
python smoke_turn.py       # SMOKE_TURN_OK  (AWB_ENGINE=demo)
python test_stream_parse.py  # STREAM_PARSE_OK
python smoke_stream.py     # SMOKE_STREAM_OK (fake claude stream-json → multi text SSE)
```

## Streaming

- Default CLI format: `AWB_CLAUDE_OUTPUT_FORMAT=stream-json` (override `text` to disable).
- Direct `claude` mode tails stdout and emits SSE `text` deltas live.
- Product chat is original-path **cc-mgr** (desktop `remoteCcQueryFactory`), not TurnRuntime/tmux.
- TurnRuntime remains for `demo` / direct-claude helpers (e.g. `session_compact`).

## Layout

```text
awb_server/
  main.py            FastAPI: /health /rpc /events /stream
  auth.py            Bearer admin | operator token
  store.py           SQLite operators/tokens/workspaces/sessions/turns
  fs.py              path sandbox under Personal Root / workspace
  rpc.py             whoami / workspace_* / fs_* / session_* / turn_* / approval_*
  runtime_claude.py  demo + direct claude (stream-json); no tmux carrier
  stream_parse.py    stream-json NDJSON → text/tool pieces
  events.py          in-process SSE bus (text deltas ephemeral)
  ccmgr.py           cc-mgr host (product Claude path)
  config.py          TOML + env
```

Phase 1–5 (core): token/fs/session/turn + rate limit + audit + process reaper.
Cindy client wiring is under `client/apps/desktop` (AWB product mode default ON).
