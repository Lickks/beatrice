#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
MYSQL_COMPOSE="$ROOT/mysql/compose.yml"
CP_COMPOSE="$ROOT/control-plane/compose.yml"
NODE_COMPOSE="$ROOT/execution-node/compose.yml"
CP_NGINX="$ROOT/control-plane/nginx.conf"
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

[[ $(grep -Ec '^  mysql:$' "$MYSQL_COMPOSE") -eq 1 ]] || fail "shared MySQL compose must define mysql exactly once"
for compose in "$CP_COMPOSE" "$NODE_COMPOSE"; do
  [[ $(grep -Ec '^  app:$' "$compose") -eq 1 ]] || fail "$(basename "$(dirname "$compose")") must define one app"
  ! grep -Eq '^  mysql:|depends_on:|data/mysql|internal:[[:space:]]*true' "$compose" || fail "$compose contains local MySQL topology"
  grep -Fq 'AWB_MYSQL_HOST:' "$compose" || fail "$compose lacks external MySQL host"
  grep -Fq 'AWB_MYSQL_PORT:' "$compose" || fail "$compose lacks external MySQL port"
  grep -Fq 'AWB_MYSQL_SSL_CA_FILE is required' "$compose" || fail "$compose does not require a MySQL CA mount"
  grep -Fq ':ro' "$compose" || fail "$compose lacks read-only secret/key mounts"
done

for role in control-plane execution-node; do
  ! grep -Eq 'MYSQL_ROOT_PASSWORD|MYSQL_IMAGE' "$ROOT/$role/.env.example" || fail "$role template contains MySQL administrator settings"
  ! grep -Eq 'data/mysql|MYSQL_ROOT_PASSWORD|MYSQL_IMAGE|^  mysql:' "$ROOT/$role/compose.yml" || fail "$role contains local MySQL settings"
done
for script in "$ROOT/mysql/provision.sh" "$ROOT/mysql/verify-privileges.sh"; do
  ! grep -Fq 'MYSQL_PWD' "$script" || fail "$(basename "$script") uses MYSQL_PWD"
  grep -Fq -- '--defaults-extra-file=' "$script" || fail "$(basename "$script") does not use a client option file"
done
grep -Fq 'GRANT OPTION' "$ROOT/mysql/verify-privileges.sh" || fail "privilege verifier does not reject GRANT OPTION"
grep -Fq ' ON *.* ' "$ROOT/mysql/verify-privileges.sh" || fail "privilege verifier does not reject global privileges"
grep -Fq 'listen 80;' "$CP_NGINX" || fail "control-plane nginx must listen on HTTP 80"
grep -Fq 'server_name beatrice.bgintech.local;' "$CP_NGINX" || fail "control-plane nginx must use the production CP host"
grep -Fq 'X-Forwarded-Proto http' "$CP_NGINX" || fail "control-plane nginx must forward http proto"
! grep -Eq 'listen 443|ssl_certificate|X-Forwarded-Proto https' "$CP_NGINX" || fail "control-plane nginx must not be the HTTPS template"

printf 'Shared MySQL topology checks passed.\n'
