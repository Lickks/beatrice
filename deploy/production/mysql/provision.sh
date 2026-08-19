#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ENV_FILE=${MYSQL_ENV_FILE:-$ROOT/.env}
INVENTORY=${1:-$ROOT/inventory.tsv}

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
[[ -f "$ENV_FILE" ]] || fail "missing $ENV_FILE"
[[ -f "$INVENTORY" ]] || fail "missing inventory: $INVENTORY"
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a
: "${MYSQL_ROOT_PASSWORD:?MYSQL_ROOT_PASSWORD is required}"

validate_identifier() {
  [[ "$2" =~ ^[A-Za-z][A-Za-z0-9_]{0,63}$ ]] || fail "$1 has an invalid MySQL identifier: $2"
}
validate_host() {
  [[ "$1" != *[%_]* ]] || fail "source_host must not contain MySQL wildcards: $1"
  [[ "$1" =~ ^([A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|([0-9]{1,3}\.){3}[0-9]{1,3})$ ]] || fail "invalid source_host: $1"
}
sql_quote() {
  local value=$1
  [[ "$value" != *$'\n'* && "$value" != *$'\r'* ]] || fail "password must not contain newlines"
  value=${value//\\/\\\\}
  value=${value//\'/\'\'}
  printf '%s' "$value"
}
mysql_root() {
  docker compose --env-file "$ENV_FILE" -f "$ROOT/compose.yml" exec -T mysql sh -c '
    set -eu
    umask 077
    option_file=$(mktemp)
    trap '\''rm -f "$option_file"'\'' EXIT
    printf "[client]\nuser=root\npassword=%s\nprotocol=socket\n" "$MYSQL_ROOT_PASSWORD" > "$option_file"
    mysql --defaults-extra-file="$option_file" --batch --skip-column-names "$@"
  ' sh "$@"
}

seen_cp=0
while IFS=$'\t' read -r role name database user source_host password_env extra || [[ -n "${role:-}" ]]; do
  [[ -n "${role:-}" && "${role:0:1}" != "#" ]] || continue
  [[ -z "${extra:-}" ]] || fail "inventory row has extra fields: $name"
  case "$role" in
    control-plane) ((seen_cp += 1)); ((seen_cp == 1)) || fail "inventory must contain only one control-plane row" ;;
    execution-node) ;;
    *) fail "invalid role: $role" ;;
  esac
  [[ -n "$name" ]] || fail "inventory name is empty"
  validate_identifier database "$database"
  validate_identifier user "$user"
  validate_host "$source_host"
  [[ "$password_env" =~ ^[A-Z][A-Z0-9_]*$ ]] || fail "invalid password_env: $password_env"
  password=${!password_env-}
  [[ ${#password} -ge 24 ]] || fail "$password_env must be set to at least 24 characters"
  password_sql=$(sql_quote "$password")
  mysql_root <<SQL
CREATE DATABASE IF NOT EXISTS \`$database\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '$user'@'$source_host' IDENTIFIED BY '$password_sql';
ALTER USER '$user'@'$source_host' IDENTIFIED BY '$password_sql';
REVOKE ALL PRIVILEGES, GRANT OPTION FROM '$user'@'$source_host';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES, CREATE TEMPORARY TABLES, LOCK TABLES ON \`$database\`.* TO '$user'@'$source_host';
SQL
done < "$INVENTORY"

((seen_cp == 1)) || fail "inventory must contain exactly one control-plane row"
printf 'Provisioned database accounts from %s.\n' "$INVENTORY"
