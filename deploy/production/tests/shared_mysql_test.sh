#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
MYSQL_COMPOSE="$ROOT/mysql/compose.yml"
CP_COMPOSE="$ROOT/control-plane/compose.yml"
NODE_COMPOSE="$ROOT/execution-node/compose.yml"
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

[[ $(grep -Ec '^  mysql:$' "$MYSQL_COMPOSE") -eq 1 ]] || fail "shared MySQL compose must define mysql exactly once"
for compose in "$CP_COMPOSE" "$NODE_COMPOSE"; do
  [[ $(grep -Ec '^  app:$' "$compose") -eq 1 ]] || fail "$(basename "$(dirname "$compose")") must define one app"
  ! grep -Eq '^  mysql:|depends_on:|data/mysql|internal:[[:space:]]*true' "$compose" || fail "$compose contains local MySQL topology"
  grep -Fq 'AWB_MYSQL_HOST:' "$compose" || fail "$compose lacks external MySQL host"
  grep -Fq 'AWB_MYSQL_PORT:' "$compose" || fail "$compose lacks external MySQL port"
  grep -Fq ':ro' "$compose" || fail "$compose lacks read-only secret/key mounts"
done

! grep -Eq 'MYSQL_ROOT_PASSWORD|MYSQL_IMAGE' "$ROOT/control-plane/.env.example" || fail "control-plane template contains MySQL administrator settings"
! grep -Eq 'MYSQL_ROOT_PASSWORD|MYSQL_IMAGE' "$ROOT/execution-node/.env.example" || fail "execution-node template contains MySQL administrator settings"
grep -Fq 'GRANT OPTION' "$ROOT/mysql/verify-privileges.sh" || fail "privilege verifier does not reject GRANT OPTION"
grep -Fq ' ON *.* ' "$ROOT/mysql/verify-privileges.sh" || fail "privilege verifier does not reject global privileges"

printf 'Shared MySQL topology checks passed.\n'
