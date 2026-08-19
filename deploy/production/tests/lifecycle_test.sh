#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
SCRIPTS="$ROOT/scripts"
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
assert_contains() { grep -Fq -- "$2" "$1" || fail "$(basename "$1") lacks: $2"; }
assert_not_contains() { ! grep -Fq -- "$2" "$1" || fail "$(basename "$1") contains forbidden text: $2"; }

for script in common.sh preflight.sh install.sh verify.sh; do
  bash -n "$SCRIPTS/$script"
  assert_contains "$SCRIPTS/$script" 'set -euo pipefail'
done

for removed in backup.sh restore.sh upgrade.sh rollback.sh; do
  [[ ! -e "$SCRIPTS/$removed" ]] || fail "$removed must not exist"
done

assert_contains "$SCRIPTS/common.sh" 'AWB_MYSQL_HOST AWB_MYSQL_PORT AWB_MYSQL_USER AWB_MYSQL_PASSWORD AWB_MYSQL_DATABASE'
assert_not_contains "$SCRIPTS/common.sh" 'MYSQL_IMAGE'
assert_not_contains "$SCRIPTS/common.sh" 'MYSQL_ROOT_PASSWORD'
assert_not_contains "$SCRIPTS/common.sh" 'wait_for_mysql'
assert_contains "$SCRIPTS/preflight.sh" 'compose run --rm --no-deps --entrypoint python app'
assert_contains "$SCRIPTS/preflight.sh" 'from awb_server.store import MysqlConfig'
assert_contains "$SCRIPTS/preflight.sh" 'SELECT 1, DATABASE()'
assert_contains "$SCRIPTS/install.sh" 'compose --pull never up -d app'
assert_not_contains "$SCRIPTS/install.sh" 'data/mysql'
assert_contains "$SCRIPTS/verify.sh" 'compose ps -q app'

printf 'Lifecycle script checks passed.\n'
