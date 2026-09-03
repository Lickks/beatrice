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

echo "SMOKE_MVP_ALL_OK"
