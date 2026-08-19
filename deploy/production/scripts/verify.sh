#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=common.sh
source "$SCRIPT_DIR/common.sh" "${1:-}"

require_command docker
require_command curl
load_env
required_variables
for name in "${REQUIRED_COMMON[@]}" "${REQUIRED_ROLE[@]}"; do
  require_var "$name"
done

mapfile -t container_ids < <(compose ps -q)
[[ ${#container_ids[@]} -eq 2 ]] || fail "expected two Compose containers"
for container_id in "${container_ids[@]}"; do
  state=$(docker inspect --format '{{.State.Status}}' "$container_id")
  [[ "$state" == running ]] || fail "a deployment container is not running"
  health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container_id")
  [[ "$health" == healthy ]] || fail "a deployment container is not healthy"
done

health_json=$(curl --fail --silent --show-error --max-time 10 http://127.0.0.1:8788/ready)
[[ "$health_json" =~ \"status\"[[:space:]]*:[[:space:]]*\"ready\" ]] || fail "ready endpoint did not return status=ready"
[[ "$health_json" =~ \"role\"[[:space:]]*:[[:space:]]*\"$ROLE\" ]] || fail "ready endpoint returned the wrong role"
if [[ "$ROLE" == execution-node ]]; then
  expected_node_id=${AWB_NODE_ID//\/\\}
  expected_node_id=${expected_node_id//\"/\\\"}
  [[ "$health_json" =~ \"node_id\"[[:space:]]*:[[:space:]]*\"$expected_node_id\" ]] || fail "ready endpoint returned the wrong node_id"
fi

info "Verification passed for $ROLE."
