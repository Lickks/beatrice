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
  [[ "$database" =~ ^[A-Za-z][A-Za-z0-9_]{0,63}$ ]] || fail "invalid database: $database"
  [[ "$user" =~ ^[A-Za-z][A-Za-z0-9_]{0,63}$ ]] || fail "invalid user: $user"
  [[ "$source_host" != *[%_]* && "$source_host" =~ ^([A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|([0-9]{1,3}\.){3}[0-9]{1,3})$ ]] || fail "invalid source_host: $source_host"
  [[ "$role" == control-plane || "$role" == execution-node ]] || fail "invalid role: $role"
  [[ "$role" != control-plane ]] || ((seen_cp += 1))
  grants=$(mysql_root -e "SHOW GRANTS FOR '$user'@'$source_host';") || fail "missing account: $user@$source_host"
  [[ "$grants" != *"GRANT OPTION"* ]] || fail "$user@$source_host has GRANT OPTION"
  [[ "$grants" != *" ON *.* "* ]] || fail "$user@$source_host has global privileges"
  [[ "$grants" == *" ON \`$database\`.* TO "* ]] || fail "$user@$source_host lacks its database grant"
  while IFS= read -r grant; do
    [[ "$grant" == *" ON \`$database\`.* TO "* || "$grant" == "GRANT USAGE ON *.*"* ]] || fail "$user@$source_host has a grant outside $database: $grant"
  done <<< "$grants"
done < "$INVENTORY"

((seen_cp == 1)) || fail "inventory must contain exactly one control-plane row"
printf 'Verified least-privilege grants from %s.\n' "$INVENTORY"
