#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh" "${1:-}"

BACKUP_DIR="${2:-}"
CONFIRM="${3:-}"
[[ -n "$BACKUP_DIR" && "$CONFIRM" == --confirm ]] || fail "usage: $0 $ROLE PRE_UPGRADE_BACKUP --confirm"
state="$ROLE_DIR/previous-release.json"
[[ -f "$state" ]] || fail "previous-release.json is missing"
require_command docker
require_command python3

mapfile -t previous_values < <(python3 - "$state" "$ROLE" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as handle:
    state = json.load(handle)
if state.get("role") != sys.argv[2]:
    raise SystemExit("previous release role does not match")
for key in ("previous_image", "previous_mysql_image", "backup"):
    value = state.get(key)
    if not isinstance(value, str) or not value or "\n" in value or "\r" in value:
        raise SystemExit(f"invalid previous release field: {key}")
    print(value)
PY
)
((${#previous_values[@]} == 3)) || fail "previous release state is invalid"
previous_image=${previous_values[0]}
previous_mysql=${previous_values[1]}
recorded_backup=${previous_values[2]}
[[ "$(CDPATH= cd -- "$BACKUP_DIR" && pwd)" == "$(CDPATH= cd -- "$recorded_backup" && pwd)" ]] || fail "rollback requires the recorded pre-upgrade backup"
docker image inspect "$previous_image" >/dev/null 2>&1 || fail "previous application image is not available locally"
docker image inspect "$previous_mysql" >/dev/null 2>&1 || fail "previous MySQL image is not available locally"

image_var=$(app_image_variable)
{
  printf '# Managed by scripts/rollback.sh; secrets belong in .env.\n'
  printf '%s=%s\n' "$image_var" "$previous_image"
  printf 'MYSQL_IMAGE=%s\n' "$previous_mysql"
} > "$RELEASE_ENV_FILE.tmp"
mv "$RELEASE_ENV_FILE.tmp" "$RELEASE_ENV_FILE"
info "Schema downgrades are not guaranteed; restoring the complete pre-upgrade database and application data."
"$SCRIPT_DIR/restore.sh" "$ROLE" "$BACKUP_DIR" --confirm
rm -f "$state"
info "Rollback completed for $ROLE using the full pre-upgrade backup."
