#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh" "${1:-}"

BACKUP_ROOT="${2:-$PRODUCTION_ROOT/backups}"
require_command docker
require_command tar
require_command sha256sum
load_env
required_variables
for name in "${REQUIRED_COMMON[@]}" "${REQUIRED_ROLE[@]}"; do require_var "$name"; done

stamp=$(date -u +%Y%m%dT%H%M%SZ)
image_var=$(app_image_variable)
version=${!image_var}
validate_safe_value version "$version"
destination="$BACKUP_ROOT/${ROLE}-${stamp}"
mkdir -p "$destination"
work=$(mktemp -d "$BACKUP_ROOT/.backup.XXXXXX")
app_was_running=false
cleanup() {
  rm -rf "$work"
  if [[ "$app_was_running" == true ]]; then compose --pull never up -d app >/dev/null; fi
}
trap cleanup EXIT

compose ps --status running -q mysql | grep -q . || fail "MySQL must be running before backup"
if compose ps --status running -q app | grep -q .; then
  app_was_running=true
  compose stop app >/dev/null
fi
compose exec -T mysql mysqldump --single-transaction --quick --routines --events --triggers \
  -uroot -p"$MYSQL_ROOT_PASSWORD" --databases "$AWB_MYSQL_DATABASE" > "$work/database.sql"

data_dir=$(app_data_dir)
mkdir -p "$data_dir"
tar -C "$(dirname "$data_dir")" -czf "$work/application-data.tar.gz" "$(basename "$data_dir")"
files=(database.sql application-data.tar.gz)
if [[ "$ROLE" == execution-node ]]; then
  key_path=$TOKEN_SIGNING_PUBLIC_KEY_FILE
  [[ "$key_path" = /* ]] || key_path="$ROLE_DIR/$key_path"
  [[ -f "$key_path" ]] || fail "execution-node public key is missing"
  cp -p "$key_path" "$work/node-token.pub"
  files+=(node-token.pub)
fi
{
  printf 'format=beatrice-backup-v1\nrole=%s\nversion=%s\ndate=%s\n' "$ROLE" "$version" "$stamp"
  for file in "${files[@]}"; do
    printf 'file\t%s\t%s\n' "$file" "$(sha256sum "$work/$file" | cut -d ' ' -f 1)"
  done
  printf 'note=Secrets are excluded; restore them separately from the approved key management system.\n'
} > "$work/manifest"
sha256sum "$work/manifest" | cut -d ' ' -f 1 > "$work/manifest.sha256"
mv "$work"/* "$destination/"
trap - EXIT
rm -rf "$work"
if [[ "$app_was_running" == true ]]; then compose --pull never up -d app >/dev/null; fi
info "Backup created: $destination"
