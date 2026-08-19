#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh" "${1:-}"

"$SCRIPT_DIR/preflight.sh" "$ROLE" install

install -d -m 0750 "$ROLE_DIR/data" "$ROLE_DIR/data/mysql"
if [[ "$ROLE" == control-plane ]]; then
  install -d -m 0750 "$ROLE_DIR/data/control-plane"
else
  install -d -m 0711 "$ROLE_DIR/data/node"
fi

compose --pull never up -d --remove-orphans
info "Installation started for $ROLE. Run verify.sh after containers become healthy."
