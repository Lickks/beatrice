#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh" "${1:-}"

BACKUP_DIR="${2:-}"
CONFIRM="${3:-}"
[[ -n "$BACKUP_DIR" && "$CONFIRM" == --confirm ]] || fail "usage: $0 $ROLE BACKUP_DIR --confirm"
BACKUP_DIR=$(CDPATH= cd -- "$BACKUP_DIR" && pwd)
require_command docker
require_command tar
require_command sha256sum
load_env
required_variables

manifest="$BACKUP_DIR/manifest"
[[ -f "$manifest" && -f "$BACKUP_DIR/manifest.sha256" ]] || fail "backup manifest is missing"
expected_manifest_hash=$(tr -d '[:space:]' < "$BACKUP_DIR/manifest.sha256")
actual_manifest_hash=$(sha256sum "$manifest" | cut -d ' ' -f 1)
[[ "$expected_manifest_hash" == "$actual_manifest_hash" ]] || fail "backup manifest checksum failed"
manifest_role=$(grep -m1 '^role=' "$manifest" | cut -d= -f2-)
[[ "$manifest_role" == "$ROLE" ]] || fail "backup role does not match requested role"
while IFS=$'\t' read -r marker file expected; do
  [[ "$marker" != file ]] && continue
  [[ "$file" != */* && "$file" != .* ]] || fail "unsafe backup file name"
  [[ -f "$BACKUP_DIR/$file" ]] || fail "backup file is missing: $file"
  actual=$(sha256sum "$BACKUP_DIR/$file" | cut -d ' ' -f 1)
  [[ "$actual" == "$expected" ]] || fail "backup checksum failed: $file"
done < "$manifest"
[[ -f "$BACKUP_DIR/database.sql" && -f "$BACKUP_DIR/application-data.tar.gz" ]] || fail "backup payload is incomplete"

data_dir=$(app_data_dir)
archive_root=$(dirname "$data_dir")
archive_name=$(basename "$data_dir")
tar -tzf "$BACKUP_DIR/application-data.tar.gz" | grep -Eq "^${archive_name}(/|$)" || fail "application data archive has the wrong root"
if tar -tzf "$BACKUP_DIR/application-data.tar.gz" | grep -Eq '(^|/)\.\.(/|$)|^/'; then fail "application data archive contains unsafe paths"; fi

compose down >/dev/null
rm -rf "$ROLE_DIR/data/mysql" "$data_dir"
install -d -m 0750 "$ROLE_DIR/data/mysql" "$archive_root"
tar -C "$archive_root" -xzf "$BACKUP_DIR/application-data.tar.gz"
if [[ "$ROLE" == execution-node && -f "$BACKUP_DIR/node-token.pub" ]]; then
  key_path=$TOKEN_SIGNING_PUBLIC_KEY_FILE
  [[ "$key_path" = /* ]] || key_path="$ROLE_DIR/$key_path"
  install -d -m 0700 "$(dirname "$key_path")"
  install -m 0444 "$BACKUP_DIR/node-token.pub" "$key_path"
fi
compose --pull never up -d mysql
wait_for_mysql
compose exec -T mysql mysql -uroot -p"$MYSQL_ROOT_PASSWORD" < "$BACKUP_DIR/database.sql"
compose --pull never up -d app
"$SCRIPT_DIR/verify.sh" "$ROLE"
info "Restore completed for $ROLE. Secrets came from the existing .env and were not restored from backup."
