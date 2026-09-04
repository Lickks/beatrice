#!/usr/bin/env bash
set -euo pipefail

export AWB_ROLE="${AWB_ROLE:?AWB_ROLE must be control-plane or execution-node}"
export AWB_DATA_DIR="${AWB_DATA_DIR:-/data}"
export AWB_MYSQL_HOST="${AWB_MYSQL_HOST:-mysql}"
export AWB_MYSQL_PORT="${AWB_MYSQL_PORT:-3306}"
export AWB_MYSQL_USER="${AWB_MYSQL_USER:-awb}"
export AWB_MYSQL_PASSWORD="${AWB_MYSQL_PASSWORD:-awbpass}"
export AWB_MYSQL_DATABASE="${AWB_MYSQL_DATABASE:?AWB_MYSQL_DATABASE is required}"
# 三个角色包各在一个目录下：shared 两边都要，另外两个各自只有本角色的镜像里有。
export PYTHONPATH="/opt/awb/server/shared:/opt/awb/server/control-plane:/opt/awb/server/execution-node:${PYTHONPATH:-}"

case "$AWB_ROLE" in
  control-plane)
    AWB_ENTRY_MODULE=awb_cp
    mkdir -p "$AWB_DATA_DIR/client-releases" "$AWB_DATA_DIR/signing"
    chown -R awb:awb "$AWB_DATA_DIR"
    chmod 0750 "$AWB_DATA_DIR/client-releases" "$AWB_DATA_DIR/signing"
    ;;
  execution-node)
    AWB_ENTRY_MODULE=awb_node
    export AWB_NODE_ID="${AWB_NODE_ID:?AWB_NODE_ID is required}"
    export AWB_NODE_NAME="${AWB_NODE_NAME:-$AWB_NODE_ID}"
    export AWB_NODE_PUBLIC_URL="${AWB_NODE_PUBLIC_URL:?AWB_NODE_PUBLIC_URL is required}"
    export AWB_CONTROL_PLANE_URL="${AWB_CONTROL_PLANE_URL:?AWB_CONTROL_PLANE_URL is required}"
    export AWB_NODE_CREDENTIAL="${AWB_NODE_CREDENTIAL:?AWB_NODE_CREDENTIAL is required}"
    export AWB_TOKEN_SIGNING_PUBLIC_KEY="${AWB_TOKEN_SIGNING_PUBLIC_KEY:-/keys/node-token.pub}"
    export AWB_CLAUDE_BIN="${AWB_CLAUDE_BIN:-claude}"
    export AWB_CC_MGR_BUNDLE="${AWB_CC_MGR_BUNDLE:-/opt/awb/cc-mgr/cc-mgr.mjs}"
    export AWB_CC_MGR_ENABLED="${AWB_CC_MGR_ENABLED:-true}"
    export AWB_ISOLATION_SANDBOX="bwrap"
    export AWB_ISOLATION_USER_PREFIX="${AWB_ISOLATION_USER_PREFIX:-awb_}"
    mkdir -p "$AWB_DATA_DIR/operators" "$AWB_DATA_DIR/ccmgr" "$AWB_DATA_DIR/ccmgr-logs" "$AWB_DATA_DIR/tmp"
    chmod 0711 "$AWB_DATA_DIR" "$AWB_DATA_DIR/operators"
    chmod 0700 "$AWB_DATA_DIR/ccmgr" "$AWB_DATA_DIR/ccmgr-logs" "$AWB_DATA_DIR/tmp"
    if ! command -v bwrap >/dev/null 2>&1; then
      echo "[entrypoint] execution-node requires bwrap" >&2
      exit 1
    fi
    if ! command -v "$AWB_CLAUDE_BIN" >/dev/null 2>&1; then
      echo "[entrypoint] Claude binary not found: $AWB_CLAUDE_BIN" >&2
      exit 1
    fi
    "$AWB_CLAUDE_BIN" --version
    ;;
  *)
    echo "[entrypoint] invalid AWB_ROLE: $AWB_ROLE" >&2
    exit 1
    ;;
esac

for i in $(seq 1 60); do
  if python - <<'PY'
import os
import pymysql

from awb_common.store import MysqlConfig

config = MysqlConfig.from_parts(
    host=os.environ["AWB_MYSQL_HOST"],
    port=int(os.environ["AWB_MYSQL_PORT"]),
    user=os.environ["AWB_MYSQL_USER"],
    password=os.environ["AWB_MYSQL_PASSWORD"],
    database=os.environ["AWB_MYSQL_DATABASE"],
    ssl_ca=os.environ.get("AWB_MYSQL_SSL_CA"),
    ssl_cert=os.environ.get("AWB_MYSQL_SSL_CERT"),
    ssl_key=os.environ.get("AWB_MYSQL_SSL_KEY"),
    ssl_verify_identity=os.environ.get("AWB_MYSQL_SSL_VERIFY_IDENTITY", "false").lower()
    in {"1", "true", "yes", "on"},
)
conn = pymysql.connect(**config.connect_kwargs())
conn.close()
PY
  then
    break
  fi
  if [[ "$i" == "60" ]]; then
    echo "[entrypoint] MySQL unavailable" >&2
    exit 1
  fi
  sleep 2
done

exec python -m "$AWB_ENTRY_MODULE" \
  --host 0.0.0.0 \
  --port "${AWB_PORT:-8788}" \
  --data-dir "$AWB_DATA_DIR" \
  --admin-token "${AWB_ADMIN_TOKEN:-}"
