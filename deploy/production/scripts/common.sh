#!/usr/bin/env bash
set -euo pipefail

PRODUCTION_ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
ROLE="${1:-}"

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

info() {
  printf '%s\n' "$*"
}

case "$ROLE" in
  control-plane|execution-node) ;;
  *) fail "usage: $0 control-plane|execution-node" ;;
esac

ROLE_DIR="$PRODUCTION_ROOT/$ROLE"
COMPOSE_FILE="$ROLE_DIR/compose.yml"
ENV_FILE="$ROLE_DIR/.env"
RELEASE_ENV_FILE="$ROLE_DIR/.release.env"

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "required command not found: $1"
}

load_env() {
  [[ -f "$ENV_FILE" ]] || fail "missing $ENV_FILE; copy .env.example and replace every placeholder"
  set -a
  # The deployment env is operator-controlled and must contain shell-compatible KEY=VALUE entries.
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  if [[ -f "$RELEASE_ENV_FILE" ]]; then
    # shellcheck disable=SC1090
    source "$RELEASE_ENV_FILE"
  fi
  set +a
}

require_var() {
  local name=$1 value
  value=${!name-}
  [[ -n "$value" ]] || fail "required variable is empty: $name"
  case "$value" in
    *REPLACE_WITH*|*CHANGE_ME*|*CHANGEME*|*example.internal*|*example.com*)
      fail "variable still contains a placeholder: $name"
      ;;
  esac
}

require_secret() {
  local name=$1 value
  require_var "$name"
  value=${!name}
  [[ ${#value} -ge 24 ]] || fail "$name must contain at least 24 characters"
  [[ "$value" != "$name" ]] || fail "$name must not equal its variable name"
}

compose() {
  local env_args=(--env-file "$ENV_FILE")
  [[ ! -f "$RELEASE_ENV_FILE" ]] || env_args+=(--env-file "$RELEASE_ENV_FILE")
  docker compose "${env_args[@]}" -f "$COMPOSE_FILE" "$@"
}

app_image_variable() {
  if [[ "$ROLE" == control-plane ]]; then
    printf '%s\n' CONTROL_PLANE_IMAGE
  else
    printf '%s\n' EXECUTION_NODE_IMAGE
  fi
}

validate_safe_value() {
  local label=$1 value=$2
  [[ "$value" =~ ^[A-Za-z0-9._/@:+-]+$ ]] || fail "$label contains unsupported characters"
}

validate_mysql_settings() {
  [[ "$AWB_MYSQL_HOST" =~ ^([A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|([0-9]{1,3}\.){3}[0-9]{1,3})$ ]] \
    || fail "AWB_MYSQL_HOST has an invalid host name or address"
  [[ "$AWB_MYSQL_PORT" =~ ^[0-9]+$ ]] && ((AWB_MYSQL_PORT >= 1 && AWB_MYSQL_PORT <= 65535)) \
    || fail "AWB_MYSQL_PORT must be between 1 and 65535"
  [[ "$AWB_MYSQL_USER" =~ ^[A-Za-z][A-Za-z0-9_]{0,31}$ ]] \
    || fail "AWB_MYSQL_USER must be a valid MySQL account name"
  [[ "$AWB_MYSQL_DATABASE" =~ ^[A-Za-z][A-Za-z0-9_]{0,63}$ ]] \
    || fail "AWB_MYSQL_DATABASE must be a valid MySQL database name"
}

required_variables() {
  REQUIRED_COMMON=(AWB_MYSQL_HOST AWB_MYSQL_PORT AWB_MYSQL_USER AWB_MYSQL_PASSWORD AWB_MYSQL_DATABASE AWB_MYSQL_SSL_CA_FILE AWB_MYSQL_SSL_CA AWB_ADMIN_TOKEN)
  if [[ "$ROLE" == control-plane ]]; then
    REQUIRED_ROLE=(CONTROL_PLANE_IMAGE AWB_PUBLIC_BASE_URL)
    SECRET_VARIABLES=(AWB_MYSQL_PASSWORD AWB_ADMIN_TOKEN)
  else
    REQUIRED_ROLE=(EXECUTION_NODE_IMAGE AWB_NODE_ID AWB_NODE_NAME AWB_NODE_PUBLIC_URL AWB_NODE_MANAGEMENT_URL AWB_CONTROL_PLANE_URL AWB_NODE_CREDENTIAL TOKEN_SIGNING_PUBLIC_KEY_FILE ANTHROPIC_BASE_URL ANTHROPIC_API_KEY ANTHROPIC_MODEL)
    SECRET_VARIABLES=(AWB_MYSQL_PASSWORD AWB_ADMIN_TOKEN AWB_NODE_CREDENTIAL ANTHROPIC_API_KEY)
  fi
}
