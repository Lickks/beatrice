#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh" "${1:-}"

RELEASE_DIR="${2:-}"
[[ -n "$RELEASE_DIR" ]] || fail "usage: $0 $ROLE RELEASE_DIR"
RELEASE_DIR=$(CDPATH= cd -- "$RELEASE_DIR" && pwd)
manifest="$RELEASE_DIR/manifest.json"
[[ -f "$manifest" && -f "$RELEASE_DIR/SHA256SUMS" && -f "$RELEASE_DIR/VERSION" ]] || fail "release metadata is incomplete"
require_command docker
require_command python3
require_command sha256sum
load_env
"$SCRIPT_DIR/preflight.sh" "$ROLE" running

mapfile -t release_values < <(python3 - "$manifest" "$ROLE" <<'PY'
import json, re, sys

with open(sys.argv[1], encoding="utf-8") as handle:
    manifest = json.load(handle)
role = sys.argv[2]
prefix = "beatrice-control-plane:" if role == "control-plane" else "beatrice-execution-node:"
version = manifest.get("version")
images = manifest.get("images")
if not isinstance(version, str) or not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z._-]*", version):
    raise SystemExit("invalid release version")
if not isinstance(images, list):
    raise SystemExit("invalid release images")
app = [item.get("tag") for item in images if isinstance(item, dict) and str(item.get("tag", "")).startswith(prefix)]
mysql = [item.get("tag") for item in images if isinstance(item, dict) and str(item.get("tag", "")).startswith("mysql:")]
if len(app) != 1 or len(mysql) != 1:
    raise SystemExit("release must contain exactly one role image and one MySQL image")
for value in (version, app[0], mysql[0]):
    if "\n" in value or "\r" in value:
        raise SystemExit("release value contains a control character")
print(version)
print(app[0])
print(mysql[0])
PY
)
((${#release_values[@]} == 3)) || fail "release manifest values are invalid"
release_version=${release_values[0]}
release_image=${release_values[1]}
mysql_image=${release_values[2]}
validate_safe_value version "$release_version"
validate_safe_value application_image "$release_image"
validate_safe_value MYSQL_IMAGE "$mysql_image"

importer="$PRODUCTION_ROOT/offline/import-release.sh"
[[ -x "$importer" ]] || fail "offline release importer is missing or not executable"
"$importer" "$RELEASE_DIR"

backup_output=$("$SCRIPT_DIR/backup.sh" "$ROLE")
backup_dir=${backup_output#Backup created: }
[[ -d "$backup_dir" ]] || fail "upgrade backup could not be located"
image_var=$(app_image_variable)
previous_image=${!image_var}
previous_mysql=$MYSQL_IMAGE
python3 - "$ROLE_DIR/previous-release.json" "$ROLE" "$release_version" "$previous_image" "$previous_mysql" "$backup_dir" <<'PY'
import json, sys

path, role, version, image, mysql, backup = sys.argv[1:]
with open(path, "w", encoding="utf-8", newline="\n") as handle:
    json.dump({"role": role, "upgraded_to": version, "previous_image": image,
               "previous_mysql_image": mysql, "backup": backup}, handle, indent=2)
    handle.write("\n")
PY
{
  printf '# Managed by scripts/upgrade.sh; secrets belong in .env.\n'
  printf '%s=%s\n' "$image_var" "$release_image"
  printf 'MYSQL_IMAGE=%s\n' "$mysql_image"
  printf 'BEATRICE_RELEASE_VERSION=%s\n' "$release_version"
} > "$RELEASE_ENV_FILE.tmp"
mv "$RELEASE_ENV_FILE.tmp" "$RELEASE_ENV_FILE"
compose --pull never up -d --remove-orphans
"$SCRIPT_DIR/verify.sh" "$ROLE"
info "Upgrade completed for $ROLE; pre-upgrade backup: $backup_dir"
