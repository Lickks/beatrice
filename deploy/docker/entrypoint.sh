#!/usr/bin/env bash
set -euo pipefail

export AWB_DATA_DIR="${AWB_DATA_DIR:-/data}"
# Product chat is original-path cc-mgr. TurnRuntime default is demo (not tmux
# product carrier). Override AWB_ENGINE=claude-tmux only for LEGACY print-mode.
export AWB_ENGINE="${AWB_ENGINE:-demo}"
export AWB_CLAUDE_BIN="${AWB_CLAUDE_BIN:-claude}"
export AWB_CLAUDE_OUTPUT_FORMAT="${AWB_CLAUDE_OUTPUT_FORMAT:-stream-json}"
export AWB_CLAUDE_INCLUDE_PARTIAL="${AWB_CLAUDE_INCLUDE_PARTIAL:-1}"
export AWB_CLAUDE_VERBOSE="${AWB_CLAUDE_VERBOSE:-1}"
export AWB_ADMIN_TOKEN="${AWB_ADMIN_TOKEN:-admin-docker-token}"
export AWB_TMUX_LOG_DIR="${AWB_TMUX_LOG_DIR:-/var/log/awb-tmux}"
export AWB_CC_MGR_BUNDLE="${AWB_CC_MGR_BUNDLE:-/opt/awb/cc-mgr/cc-mgr.mjs}"
export AWB_CC_MGR_ENABLED="${AWB_CC_MGR_ENABLED:-true}"
export PYTHONPATH="/opt/awb/server:${PYTHONPATH:-}"
export CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT="${CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT:-1}"

# MySQL (compose service name `mysql` by default)
export AWB_MYSQL_HOST="${AWB_MYSQL_HOST:-mysql}"
export AWB_MYSQL_PORT="${AWB_MYSQL_PORT:-3306}"
export AWB_MYSQL_USER="${AWB_MYSQL_USER:-awb}"
export AWB_MYSQL_PASSWORD="${AWB_MYSQL_PASSWORD:-awbpass}"
export AWB_MYSQL_DATABASE="${AWB_MYSQL_DATABASE:-awb}"
export AWB_PUBLIC_BASE_URL="${AWB_PUBLIC_BASE_URL:-http://127.0.0.1:8788}"

# Claude Code / Anthropic-compatible gateway (must be set via compose env_file)
export ANTHROPIC_BASE_URL="${ANTHROPIC_BASE_URL:-}"
export ANTHROPIC_API_KEY="${ANTHROPIC_API_KEY:-}"
export ANTHROPIC_MODEL="${ANTHROPIC_MODEL:-deepseek-v4-flash}"
export ANTHROPIC_DEFAULT_SONNET_MODEL="${ANTHROPIC_DEFAULT_SONNET_MODEL:-$ANTHROPIC_MODEL}"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="${ANTHROPIC_DEFAULT_HAIKU_MODEL:-$ANTHROPIC_MODEL}"
export ANTHROPIC_DEFAULT_OPUS_MODEL="${ANTHROPIC_DEFAULT_OPUS_MODEL:-$ANTHROPIC_MODEL}"
# Claude Code also accepts API key via this name in some builds
export ANTHROPIC_AUTH_TOKEN="${ANTHROPIC_AUTH_TOKEN:-$ANTHROPIC_API_KEY}"

mkdir -p "$AWB_DATA_DIR" "$AWB_TMUX_LOG_DIR"
chown -R awb:awb "$AWB_DATA_DIR" "$AWB_TMUX_LOG_DIR" || true

if [[ -z "${ANTHROPIC_API_KEY}" || -z "${ANTHROPIC_BASE_URL}" ]]; then
  echo "[entrypoint] ERROR: ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY are required for real Claude Code"
  echo "[entrypoint] got BASE_URL='${ANTHROPIC_BASE_URL}' KEY_len=${#ANTHROPIC_API_KEY}"
  exit 1
fi
echo "[entrypoint] Claude gateway: $ANTHROPIC_BASE_URL model=$ANTHROPIC_MODEL key_len=${#ANTHROPIC_API_KEY}"
echo "[entrypoint] MySQL ${AWB_MYSQL_USER}@${AWB_MYSQL_HOST}:${AWB_MYSQL_PORT}/${AWB_MYSQL_DATABASE}"

run_as_awb() {
  if command -v gosu >/dev/null 2>&1; then
    gosu awb "$@"
  else
    su -s /bin/bash awb -c "$*"
  fi
}

# Wait for MySQL
for i in $(seq 1 60); do
  if run_as_awb python - <<'PY'
import os, sys
sys.path.insert(0, "/opt/awb/server")
from awb_server.config import load_settings
from awb_server.store import Store
s = load_settings()
Store(s.mysql_config(), s.operators_root)
print("mysql-ok")
PY
  then
    break
  fi
  echo "[entrypoint] waiting for mysql ($i)..."
  sleep 2
done

# Seed lab operators once (marker file under data dir)
SEED_MARK="$AWB_DATA_DIR/.seeded_operators"
if [[ ! -f "$SEED_MARK" ]]; then
  run_as_awb python /opt/awb/control/awbctl.py --data-dir "$AWB_DATA_DIR" operator create alice --display-name Alice || true
  run_as_awb python /opt/awb/control/awbctl.py --data-dir "$AWB_DATA_DIR" operator create bob --display-name Bob || true
  run_as_awb python /opt/awb/control/awbctl.py --data-dir "$AWB_DATA_DIR" token issue --operator alice --profile \
    --server-url "${AWB_PUBLIC_BASE_URL}" > "$AWB_DATA_DIR/alice-profile.json" || true
  run_as_awb python /opt/awb/control/awbctl.py --data-dir "$AWB_DATA_DIR" token issue --operator bob --profile \
    --server-url "${AWB_PUBLIC_BASE_URL}" > "$AWB_DATA_DIR/bob-profile.json" || true
  touch "$SEED_MARK"
  chown awb:awb "$AWB_DATA_DIR"/*.json "$SEED_MARK" 2>/dev/null || true
  echo "[entrypoint] seeded alice/bob under $AWB_DATA_DIR"
fi

# tmux server as awb (so sessions are owned by awb)
run_as_awb tmux start-server 2>/dev/null || true

if ! command -v "${AWB_CLAUDE_BIN}" >/dev/null 2>&1; then
  echo "[entrypoint] ERROR: claude binary not found: $AWB_CLAUDE_BIN"
  exit 1
fi
run_as_awb "${AWB_CLAUDE_BIN}" --version || true

# Drop privileges for the long-running server + child tmux/claude
exec gosu awb python -m awb_server \
  --host 0.0.0.0 \
  --port "${AWB_PORT:-8788}" \
  --data-dir "$AWB_DATA_DIR" \
  --admin-token "$AWB_ADMIN_TOKEN"
