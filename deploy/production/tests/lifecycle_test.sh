#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
SCRIPTS="$ROOT/scripts"
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
assert_contains() { grep -Fq -- "$2" "$1" || fail "$(basename "$1") lacks: $2"; }
assert_not_contains() { ! grep -Fq -- "$2" "$1" || fail "$(basename "$1") contains forbidden text: $2"; }

for script in common.sh preflight.sh install.sh verify.sh backup.sh restore.sh upgrade.sh rollback.sh; do
  bash -n "$SCRIPTS/$script"
  assert_contains "$SCRIPTS/$script" 'set -euo pipefail'
done

assert_contains "$SCRIPTS/backup.sh" 'compose exec -T mysql mysqldump --single-transaction'
assert_contains "$SCRIPTS/backup.sh" 'compose stop app'
assert_contains "$SCRIPTS/backup.sh" 'application-data.tar.gz'
assert_not_contains "$SCRIPTS/backup.sh" 'data/mysql'
assert_not_contains "$SCRIPTS/backup.sh" '.env" "$work'
assert_contains "$SCRIPTS/restore.sh" '--confirm'
assert_contains "$SCRIPTS/restore.sh" 'compose down'
assert_contains "$SCRIPTS/restore.sh" 'wait_for_mysql'
assert_contains "$SCRIPTS/restore.sh" 'verify.sh'
assert_contains "$SCRIPTS/upgrade.sh" 'preflight.sh" "$ROLE" running'
assert_contains "$SCRIPTS/upgrade.sh" 'offline/import-release.sh'
assert_contains "$SCRIPTS/upgrade.sh" 'manifest.json'
assert_contains "$SCRIPTS/upgrade.sh" 'previous-release.json'
assert_contains "$SCRIPTS/upgrade.sh" 'RELEASE_ENV_FILE'
assert_not_contains "$SCRIPTS/upgrade.sh" 'source "$manifest"'
assert_contains "$SCRIPTS/rollback.sh" '--confirm'
assert_contains "$SCRIPTS/rollback.sh" 'restore.sh'
assert_not_contains "$SCRIPTS/rollback.sh" 'up -d --remove-orphans'
assert_contains "$SCRIPTS/preflight.sh" '[[ "$MODE" == install ]]'

printf 'Lifecycle script checks passed.\n'
