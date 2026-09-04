#!/usr/bin/env bash
# One-shot MVP automated acceptance (no Electron UI).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

echo "==> server smoke_fs"
python server/tests/smoke_fs.py

echo "==> product mode C1/C2/C7"
node scripts/smoke/smoke_awb_product_mode.mjs

echo "==> phase5 hardening"
python scripts/smoke/smoke_awb_hardening.py

echo "==> admin api"
python scripts/smoke/smoke_admin_api.py

echo "==> codex bridge"
if [ -n "${AWB_SMOKE_SERVER_URL:-}" ] && [ -n "${AWB_SMOKE_TOKEN:-}" ]; then
  node scripts/smoke/smoke_awb_codex_bridge.mjs "$AWB_SMOKE_SERVER_URL" "$AWB_SMOKE_TOKEN"
else
  echo "!! NOT EXERCISED: codex bridge needs AWB_SMOKE_SERVER_URL + AWB_SMOKE_TOKEN"
  echo "!! 本轮没有验证 codex 桥连通性，不要把下面的 OK 读成它通过了"
fi

echo "SMOKE_MVP_ALL_OK"
