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
export AWB_ISOLATION_MODE="${AWB_ISOLATION_MODE:-os_user_sandbox}"
export AWB_ISOLATION_SANDBOX="${AWB_ISOLATION_SANDBOX:-bwrap}"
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

mkdir -p "$AWB_DATA_DIR" "$AWB_DATA_DIR/client-releases"
chown awb:awb "$AWB_DATA_DIR/client-releases"
chmod 0750 "$AWB_DATA_DIR/client-releases"
# NOTE: we intentionally do NOT `chown -R awb:awb` here. With OS isolation each
# operator's tree is owned by its own uid (provisioned below / by awbctl). Only
# the data dir root + SQLite/audit files stay with the supervisor user.

if [[ -z "${ANTHROPIC_API_KEY}" || -z "${ANTHROPIC_BASE_URL}" ]]; then
  echo "[entrypoint] WARN: ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY unset"
  echo "[entrypoint] configure them in Admin /settings, or switch to claude_subscription"
else
  echo "[entrypoint] Claude gateway: $ANTHROPIC_BASE_URL model=$ANTHROPIC_MODEL key_len=${#ANTHROPIC_API_KEY}"
fi
echo "[entrypoint] MySQL ${AWB_MYSQL_USER}@${AWB_MYSQL_HOST}:${AWB_MYSQL_PORT}/${AWB_MYSQL_DATABASE}"
echo "[entrypoint] OS isolation: enabled=${AWB_ISOLATION_ENABLED} mode=${AWB_ISOLATION_MODE} sandbox=${AWB_ISOLATION_SANDBOX}"
if [[ "${AWB_ISOLATION_MODE}" == "os_user_sandbox" ]]; then
  if ! command -v bwrap >/dev/null 2>&1; then
    echo "[entrypoint] ERROR: AWB_ISOLATION_MODE=os_user_sandbox requires bwrap (bubblewrap)"
    exit 1
  fi
  echo "[entrypoint] bwrap: $(command -v bwrap)"
fi

run_as_awb() {
  if command -v gosu >/dev/null 2>&1; then
    gosu awb "$@"
  else
    su -s /bin/bash awb -c "$*"
  fi
}

# Auto-provision per-operator Linux users. The server runs as root (auto-
# provisioning model), so AWB creates the unix users itself and the admin does
# not need to run useradd. Env: AWB_ISOLATION_USERS="alice:30001,bob:30002"
# (spec is operator-name:uid; the OS user gets the isolation prefix, e.g.
# operator `alice` -> `awb_alice`).
provision_os_users() {
  if [[ "${AWB_ISOLATION_ENABLED}" != "true" ]]; then
    echo "[entrypoint] OS isolation disabled; skipping unix user provisioning"
    return
  fi
  local spec="${AWB_ISOLATION_USERS:-alice:30001,bob:30002}"
  local prefix="${AWB_ISOLATION_USER_PREFIX:-awb_}"
  local entry uid user unix_user
  IFS=',' read -ra entries <<< "$spec"
  for entry in "${entries[@]}"; do
    user="${entry%%:*}"
    uid="${entry##*:}"
    if [[ -z "$user" || "$uid" == "$user" ]]; then
      continue
    fi
    unix_user="${prefix}${user}"
    if id "$unix_user" >/dev/null 2>&1; then
      echo "[entrypoint] unix user ${unix_user} (uid ${uid}) already exists"
    else
      useradd -m -s /usr/sbin/nologin -u "$uid" "$unix_user" \
        && echo "[entrypoint] created unix user ${unix_user} (uid ${uid})" \
        || echo "[entrypoint] WARN: useradd ${unix_user} failed"
    fi
  done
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

provision_os_users

# Seed lab operators once (marker file under data dir). Operators are created
# with ensure-os so AWB auto-creates the Linux user + chowns the OS tree, and
# re-running against a persisted data volume upgrades existing operators.
SEED_MARK="$AWB_DATA_DIR/.seeded_operators"
if [[ ! -f "$SEED_MARK" ]]; then
  # ensure-os needs root (useradd + chown): run as the container root, not gosu awb.
  python /opt/awb/control/awbctl.py --data-dir "$AWB_DATA_DIR" \
    operator ensure-os alice --display-name Alice \
    --isolation-mode "${AWB_ISOLATION_MODE}" --unix-uid 30001 || true
  python /opt/awb/control/awbctl.py --data-dir "$AWB_DATA_DIR" \
    operator ensure-os bob --display-name Bob \
    --isolation-mode "${AWB_ISOLATION_MODE}" --unix-uid 30002 || true
  run_as_awb python /opt/awb/control/awbctl.py --data-dir "$AWB_DATA_DIR" token issue --operator alice --profile \
    --server-url "${AWB_PUBLIC_BASE_URL}" > "$AWB_DATA_DIR/alice-profile.json" || true
  run_as_awb python /opt/awb/control/awbctl.py --data-dir "$AWB_DATA_DIR" token issue --operator bob --profile \
    --server-url "${AWB_PUBLIC_BASE_URL}" > "$AWB_DATA_DIR/bob-profile.json" || true
  touch "$SEED_MARK"
  chown awb:awb "$AWB_DATA_DIR"/*.json "$SEED_MARK" 2>/dev/null || true
  echo "[entrypoint] seeded alice/bob under $AWB_DATA_DIR"
else
  # Data volume already seeded (possibly pre-isolation): ensure OS binding now.
  # alice/bob stay pinned to the lab UIDs; every other operator is recreated
  # from the operators table when the Server starts (passwd is ephemeral).
  echo "[entrypoint] existing seed marker; ensuring OS isolation bindings"
  python /opt/awb/control/awbctl.py --data-dir "$AWB_DATA_DIR" \
    operator ensure-os alice --isolation-mode "${AWB_ISOLATION_MODE}" --unix-uid 30001 || true
  python /opt/awb/control/awbctl.py --data-dir "$AWB_DATA_DIR" \
    operator ensure-os bob --isolation-mode "${AWB_ISOLATION_MODE}" --unix-uid 30002 || true
fi

# Data-dir hardening: operator processes (os_user) must not enumerate or read
# supervisor-owned secrets. 0711 = traverse known paths only (no list).
# Profiles contain access_tokens; audit/sqlite are control-plane data.
chmod 711 "$AWB_DATA_DIR" 2>/dev/null || true
if [[ -d "$AWB_DATA_DIR/operators" ]]; then
  chmod 711 "$AWB_DATA_DIR/operators" || true
fi
for f in "$AWB_DATA_DIR"/*-profile.json "$AWB_DATA_DIR"/audit.jsonl "$AWB_DATA_DIR"/awb.sqlite3 "$AWB_DATA_DIR"/.seeded_operators; do
  if [[ -e "$f" ]]; then
    chmod 600 "$f" 2>/dev/null || true
    chown root:root "$f" 2>/dev/null || true
  fi
done
for d in ccmgr ccmgr-logs tmp; do
  if [[ -d "$AWB_DATA_DIR/$d" ]]; then
    chmod 700 "$AWB_DATA_DIR/$d" 2>/dev/null || true
    chown root:root "$AWB_DATA_DIR/$d" 2>/dev/null || true
  fi
done

# Sandbox fail-closed smoke: the operator sandbox must actually exec a shell
# at the dropped uid before we serve traffic. Doctor only checks that
# bwrap/setpriv exist; a broken bwrap argv (missing bind-parent --dir →
# 0700 root, Permission denied) surfaces only on the first real turn as
# "回复到一半停止 / 不理我". Fail fast at boot instead.
sandbox_smoke() {
  PYTHONPATH=/opt/awb/server python - <<'PY'
import sys
sys.path.insert(0, "/opt/awb/server")
from awb_server.config import load_settings
from awb_server.store import Store
from awb_server.isolation import doctor_operator

s = load_settings()
store = Store(s.mysql_config(), s.operators_root)
op = store.get_operator_by_name("alice") or store.get_operator_by_name("bob")
if op is None:
    print("[entrypoint] sandbox smoke: no seeded operator, skipping")
    raise SystemExit(0)
if (op.isolation_mode or "").strip().lower() != "os_user_sandbox":
    print(f"[entrypoint] sandbox smoke: mode={op.isolation_mode}, skipping")
    raise SystemExit(0)
checks = doctor_operator(op, s, store=store).get("checks", [])
for c in checks:
    if c["name"] == "sandbox_shell_exec":
        print(f"[entrypoint] sandbox smoke {op.name}: {'ok' if c['ok'] else 'FAIL'} - {c.get('detail')}")
        raise SystemExit(0 if c["ok"] else 1)
print("[entrypoint] sandbox smoke: doctor check missing (isolation off?)")
raise SystemExit(0)
PY
}
if [[ "${AWB_ISOLATION_MODE}" == "os_user_sandbox" ]]; then
  echo "[entrypoint] running sandbox fail-closed smoke"
  if ! sandbox_smoke; then
    echo "[entrypoint] ERROR: operator sandbox cannot execute commands; refusing to start"
    exit 1
  fi
fi

if ! command -v "${AWB_CLAUDE_BIN}" >/dev/null 2>&1; then
  echo "[entrypoint] ERROR: claude binary not found: $AWB_CLAUDE_BIN"
  exit 1
fi
run_as_awb "${AWB_CLAUDE_BIN}" --version || true

# Run the server as root inside the container (container root stays constrained
# by seccomp/caps) so AWB can auto-provision unix users (useradd), chown the
# per-operator trees and setuid to operator uids when spawning claude/cc-mgr.
exec python -m awb_server \
  --host 0.0.0.0 \
  --port "${AWB_PORT:-8788}" \
  --data-dir "$AWB_DATA_DIR" \
  --admin-token "$AWB_ADMIN_TOKEN"
