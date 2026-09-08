#!/bin/bash
# DDL 一致性闸门：用当前代码在空库上建一次表，mysqldump --no-data，与
# scripts/smoke/ddl-baseline/baseline-schema-{node,control}.sql 逐行 diff。
#
#   scripts/smoke/ddl_gate.sh node
#   scripts/smoke/ddl_gate.sh control
#   scripts/smoke/ddl_gate.sh            # 两个都跑
#
# 需要一个能连的 MySQL 8。默认 127.0.0.1:3306 / awb / awbpass，可用
# AWB_MYSQL_HOST / _PORT / _USER / _PASSWORD 覆盖。mysqldump 路径用
# MYSQLDUMP 覆盖，默认走 PATH。
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MYSQLDUMP="${MYSQLDUMP:-mysqldump}"
export AWB_MYSQL_HOST="${AWB_MYSQL_HOST:-127.0.0.1}"
export AWB_MYSQL_PORT="${AWB_MYSQL_PORT:-3306}"
export AWB_MYSQL_USER="${AWB_MYSQL_USER:-awb}"
export AWB_MYSQL_PASSWORD="${AWB_MYSQL_PASSWORD:-awbpass}"
export AWB_DDLGATE_REPO="$REPO"

gate_one() {
  local role="$1"
  local db="ddlgate_$role"
  local baseline="$REPO/scripts/smoke/ddl-baseline/baseline-schema-$role.sql"
  local actual
  actual="$(mktemp)"

  AWB_DDLGATE_DB="$db" python - "$role" <<'PY' || return 1
import os, sys, tempfile
repo = os.environ["AWB_DDLGATE_REPO"]
sys.path[:0] = [
    os.path.join(repo, "server", d)
    for d in ("shared", "control-plane", "execution-node")
]
import pymysql
db = os.environ["AWB_DDLGATE_DB"]
conn = dict(
    host=os.environ["AWB_MYSQL_HOST"], port=int(os.environ["AWB_MYSQL_PORT"]),
    user=os.environ["AWB_MYSQL_USER"], password=os.environ["AWB_MYSQL_PASSWORD"],
)
c = pymysql.connect(**conn); cur = c.cursor()
cur.execute(f"DROP DATABASE IF EXISTS `{db}`")
cur.execute(f"CREATE DATABASE `{db}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci")
c.commit(); c.close()

from awb_common.db import MysqlConfig
cfg = MysqlConfig.from_parts(database=db, **conn)
if sys.argv[1] == "node":
    from awb_common.store.base import Store
    Store(cfg, tempfile.mkdtemp(prefix="ddlgate-"))
else:
    from awb_cp.control_store import ControlStore
    ControlStore(cfg)
PY

  "$MYSQLDUMP" -h"$AWB_MYSQL_HOST" -P"$AWB_MYSQL_PORT" -u"$AWB_MYSQL_USER" \
    -p"$AWB_MYSQL_PASSWORD" --no-data --skip-dump-date --skip-add-drop-table \
    --compact --skip-comments "$db" 2>/dev/null > "$actual"

  if diff -u "$baseline" "$actual"; then
    echo "DDL gate OK: $role"
    rm -f "$actual"
    return 0
  fi
  echo "DDL gate FAILED: $role (actual dump kept at $actual)"
  return 1
}

rc=0
for role in ${1:-node control}; do
  gate_one "$role" || rc=1
done
exit $rc
