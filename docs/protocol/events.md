# Events / stream (Phase 2+)

## Endpoints

| path | auth |
|---|---|
| `GET /events?session_id=&token=` | Bearer or `token` query (EventSource-friendly) |
| `GET /stream?session_id=` | `Authorization: Bearer` |

Media type: `text/event-stream`

## Event payload

```json
{
  "type": "turn_started|text|tool|approval|done|error",
  "session_id": "sess_...",
  "turn_id": "turn_...",
  "data": {},
  "ts": 1710000000.0
}
```

| type | data |
|---|---|
| `turn_started` | `mode`, `input` |
| `text` | `text` (incremental delta), optional `delta: true` |
| `tool` | tool fields (`name`, `path`, `input`, …) |
| `approval` | `approval_id`, `tool_name`, `detail`, `status` |
| `done` | `output` (full assistant text), `resume_id` |
| `error` | `error`, optional `code` |

### Streaming semantics

- Product engines (`claude`, `claude-tmux`) use Claude CLI `--output-format stream-json` and emit **many** `text` events as tokens/partials arrive.
- `text` events are **deltas** (append). Clients must not re-append `done.output` if deltas were already applied.
- `done.output` is the authoritative full text for persistence / late joiners with zero deltas.
- Server EventBus keeps boundary events (`turn_started` / `tool` / `approval` / `done` / `error`) in replay history; high-frequency `text` deltas are live-only (not replayed) to avoid token flood.

Keepalive: SSE comment `: keepalive` every ~25s.
