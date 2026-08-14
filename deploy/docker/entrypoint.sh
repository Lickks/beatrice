#!/usr/bin/env bash
set -euo pipefail

export AWB_DATA_DIR="${AWB_DATA_DIR:-/data}"
# Product chat is original-path cc-mgr. TurnRuntime default is demo.
export AWB_ENGINE="${AWB_ENGINE:-demo}"
export AWB_CLAUDE_BIN="${AWB_CLAUDE_BIN:-claude}"
export AWB_CLAUDE_OUTPUT_FORMAT="${AWB_CLAUDE_OUTPUT_FORMAT:-stream-json}"
export AWB_CLAUDE_INCLUDE_PARTIAL="${AWB_CLAUDE_INCLUDE_PARTIAL:-1}"
export AWB_CLAUDE_VERBOSE="${AWB_CLAUDE_VERBOSE:-1}"
export AWB_ADMIN_TOKEN="${AWB_ADMIN_TOKEN:-admin-docker-token}"
export AWB_CC_MGR_BUNDLE="${AWB_CC_MGR_BUNDLE:-/opt/awb/cc-mgr/cc-mgr.mjs}"
export AWB_CC_MGR_ENABLED="${AWB_CC_MGR_ENABLED:-true}"
export PYTHONPATH="/opt/awb/server:${PYTHONPATH:-}"
export CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT="${CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT:-1}"
# OS isolation: per-operator Linux users (default ON in the Docker Linux lab).
export AWB_ISOLATION_ENABLED="${AWB_ISOLATION_ENABLED:-true}"
export AWB_ISOLATION_MODE="${AWB_ISOLATION_MODE:-os_user}"
export AWB_ISOLATION_USER_PREFIX="${AWB_ISOLATION_USER_PREFIX:-awb_}"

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

mkdir -p "$AWB_DATA_DIR"
# NOTE: we intentionally do NOT `chown -R awb:awb` here. With OS isolation each
# operator's tree is owned by its own uid (provisioned below / by awbctl). Only
# the data dir root + SQLite/audit files stay with the supervisor user.

if [[ -z "${ANTHROPIC_API_KEY}" || -z "${ANTHROPIC_BASE_URL}" ]]; then
  echo "[entrypoint] ERROR: ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY are required for real Claude Code"
  echo "[entrypoint] got BASE_URL='${ANTHROPIC_BASE_URL}' KEY_len=${#ANTHROPIC_API_KEY}"
  exit 1
fi
echo "[entrypoint] Claude gateway: $ANTHROPIC_BASE_URL model=$ANTHROPIC_MODEL key_len=${#ANTHROPIC_API_KEY}"
echo "[entrypoint] MySQL ${AWB_MYSQL_USER}@${AWB_MYSQL_HOST}:${AWB_MYSQL_PORT}/${AWB_MYSQL_DATABASE}"
echo "[entrypoint] OS isolation: enabled=${AWB_ISOLATION_ENABLED} mode=${AWB_ISOLATION_MODE}"

run_as_awb() {
  if command -v gosu >/dev/null 2>&1; then
    gosu awb "$@"
  else
    su -s /bin/bash awb -c "$*"
  fi
}

# Per-operator Linux users are created by the ADMIN on the host, not by this
# script (AWB never runs useradd for you). To enable uid isolation:
#   sudo useradd -m -s /usr/sbin/nologin -u 30001 awb_alice
#   sudo useradd -m -s /usr/sbin/nologin -u 30002 awb_bob
# Then bind them to AWB operators in the Web admin (or via awbctl --os-user).
# The server also needs sudoers rules to spawn claude/cc-mgr as those users:
#   echo 'awb ALL=(awb_alice,awb_bob) NOPASSWD: ALL' > /etc/sudoers.d/awb
echo "[entrypoint] OS isolation: enabled=${AWB_ISOLATION_ENABLED} mode=${AWB_ISOLATION_MODE}"
echo "[entrypoint] create unix users manually, e.g. 'sudo useradd -m -u 30001 awb_alice'"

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

# Seed lab operators once (marker file under data dir). Operators are created
# without --os-user; the admin binds unix users in Web admin / awbctl later so
# the lab keeps working even before any Linux user exists.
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

if ! command -v "${AWB_CLAUDE_BIN}" >/dev/null 2>&1; then
  echo "[entrypoint] ERROR: claude binary not found: $AWB_CLAUDE_BIN"
  exit 1
fi
run_as_awb "${AWB_CLAUDE_BIN}" --version || true

# Run the server as the unprivileged `awb` user. OS isolation spawns claude/
# cc-mgr children via runuser/sudo as the operator uid (sudoers rules above);
# the server itself never runs as root.
exec gosu awb python -m awb_server \
  --host 0.0.0.0 \
  --port "${AWB_PORT:-8788}" \
  --data-dir "$AWB_DATA_DIR" \
  --admin-token "$AWB_ADMIN_TOKEN"
