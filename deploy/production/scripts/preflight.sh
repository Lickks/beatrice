#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh" "${1:-}"

[[ "$(uname -s)" == Linux ]] || fail "production deployment requires Linux"
require_command docker
require_command sha256sum
require_command ss
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required"
docker info >/dev/null 2>&1 || fail "Docker daemon is unavailable"

load_env
required_variables
for name in "${REQUIRED_COMMON[@]}" "${REQUIRED_ROLE[@]}"; do
  require_var "$name"
done
for name in "${SECRET_VARIABLES[@]}"; do
  require_secret "$name"
done
validate_mysql_settings

available_kb=$(df -Pk "$ROLE_DIR" | tail -n 1 | tr -s ' ' | cut -d ' ' -f 4)
minimum_kb=$((20 * 1024 * 1024))
[[ "$available_kb" =~ ^[0-9]+$ ]] || fail "could not determine available disk space"
(( available_kb >= minimum_kb )) || fail "at least 20 GiB free disk space is required"

if ss -H -ltn 'sport = :8788' 2>/dev/null | grep -q .; then
  fail "TCP port 8788 is already in use"
fi

image_variable=$(app_image_variable)
image=${!image_variable}
docker image inspect "$image" >/dev/null 2>&1 || fail "required local image is missing: $image"

ca_path=$AWB_MYSQL_SSL_CA_FILE
[[ "$ca_path" = /* ]] || ca_path="$ROLE_DIR/$ca_path"
[[ -f "$ca_path" && -r "$ca_path" ]] || fail "MySQL CA file is missing or unreadable"

if [[ "$ROLE" == execution-node ]]; then
  key_path=$TOKEN_SIGNING_PUBLIC_KEY_FILE
  [[ "$key_path" = /* ]] || key_path="$ROLE_DIR/$key_path"
  [[ -f "$key_path" && -r "$key_path" ]] || fail "token signing public key is missing or unreadable"
  grep -q -- 'BEGIN PUBLIC KEY' "$key_path" || fail "token signing public key is not PEM public key data"
fi

shopt -s nullglob
archives=("$ROLE_DIR"/*.tar "$ROLE_DIR"/*.tar.gz "$ROLE_DIR"/*.tgz)
for archive in "${archives[@]}"; do
  checksum_file="$archive.sha256"
  [[ -f "$checksum_file" ]] || fail "release archive has no checksum file: $(basename "$archive")"
  (cd "$ROLE_DIR" && sha256sum --check --status "$(basename "$checksum_file")") || fail "release archive checksum failed: $(basename "$archive")"
done
shopt -u nullglob

compose config --quiet
compose run --rm --no-deps --entrypoint python app - <<'PY'
import os

import pymysql

from awb_server.store import MysqlConfig

cfg = MysqlConfig.from_parts(
    host=os.environ["AWB_MYSQL_HOST"],
    port=int(os.environ["AWB_MYSQL_PORT"]),
    user=os.environ["AWB_MYSQL_USER"],
    password=os.environ["AWB_MYSQL_PASSWORD"],
    database=os.environ["AWB_MYSQL_DATABASE"],
    ssl_ca=os.environ["AWB_MYSQL_SSL_CA"],
)
connection = pymysql.connect(**cfg.connect_kwargs())
try:
    with connection.cursor() as cursor:
        cursor.execute("SELECT 1, DATABASE()")
        row = cursor.fetchone()
    if row.get("1") != 1 or row.get("DATABASE()") != cfg.database:
        raise SystemExit("MySQL probe returned an unexpected database")
finally:
    connection.close()
PY

info "Preflight passed for $ROLE."
