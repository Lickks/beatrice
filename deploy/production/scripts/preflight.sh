#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh" "${1:-}"

MODE="${2:-install}"
case "$MODE" in
  install|running) ;;
  *) fail "usage: $0 control-plane|execution-node [install|running]" ;;
esac

[[ "$(uname -s)" == Linux ]] || fail "production deployment requires Linux"
require_command docker
require_command curl
require_command sha256sum
require_command ss
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required"
docker info >/dev/null 2>&1 || fail "Docker daemon is unavailable"

load_env
required_variables
for name in "${REQUIRED_COMMON[@]}" "${REQUIRED_ROLE[@]}"; do
  require_var "$name"
done
for name in "${SECRET_VARIABLES[@]}"; do
  require_secret "$name"
done

available_kb=$(df -Pk "$ROLE_DIR" | tail -n 1 | tr -s ' ' | cut -d ' ' -f 4)
minimum_kb=$((20 * 1024 * 1024))
[[ "$available_kb" =~ ^[0-9]+$ ]] || fail "could not determine available disk space"
(( available_kb >= minimum_kb )) || fail "at least 20 GiB free disk space is required"

if [[ "$MODE" == install ]] && ss -H -ltn 'sport = :8788' 2>/dev/null | grep -q .; then
  fail "TCP port 8788 is already in use"
fi

images=("$MYSQL_IMAGE")
if [[ "$ROLE" == control-plane ]]; then
  images+=("$CONTROL_PLANE_IMAGE")
else
  images+=("$EXECUTION_NODE_IMAGE")
  key_path=$TOKEN_SIGNING_PUBLIC_KEY_FILE
  [[ "$key_path" = /* ]] || key_path="$ROLE_DIR/$key_path"
  [[ -f "$key_path" && -r "$key_path" ]] || fail "token signing public key is missing or unreadable"
  grep -q -- 'BEGIN PUBLIC KEY' "$key_path" || fail "token signing public key is not PEM public key data"
fi
for image in "${images[@]}"; do
  docker image inspect "$image" >/dev/null 2>&1 || fail "required local image is missing: $image"
done

shopt -s nullglob
archives=("$ROLE_DIR"/*.tar "$ROLE_DIR"/*.tar.gz "$ROLE_DIR"/*.tgz)
for archive in "${archives[@]}"; do
  checksum_file="$archive.sha256"
  [[ -f "$checksum_file" ]] || fail "release archive has no checksum file: $(basename "$archive")"
  (cd "$ROLE_DIR" && sha256sum --check --status "$(basename "$checksum_file")") || fail "release archive checksum failed: $(basename "$archive")"
done
shopt -u nullglob

compose config --quiet
info "Preflight passed for $ROLE ($MODE)."
