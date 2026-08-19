#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh" "${1:-}"

install -d -m 0750 "$ROLE_DIR/data"
if [[ "$ROLE" == control-plane ]]; then
  install -d -m 0750 "$ROLE_DIR/data/control-plane"
else
  install -d -m 0711 "$ROLE_DIR/data/node"
  install -d -m 0700 "$ROLE_DIR/keys"
fi

"$SCRIPT_DIR/preflight.sh" "$ROLE"

compose --pull never up -d app
info "Installation started for $ROLE. Run verify.sh after the app container becomes healthy."
