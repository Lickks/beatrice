#!/usr/bin/env bash
# One-shot MVP automated acceptance (no Electron UI).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "==> server smoke_fs"
python server/smoke_fs.py

echo "==> server smoke_turn"
python server/smoke_turn.py

echo "==> alice/bob dual"
python scripts/smoke_awb_alice_bob.py

echo "==> product mode C1/C2/C7"
node scripts/smoke_awb_product_mode.mjs

echo "==> phase5 hardening"
python scripts/smoke_awb_hardening.py

echo "==> admin api"
python scripts/smoke_admin_api.py

echo "==> os isolation (cross-tenant negatives)"
python scripts/smoke_awb_os_isolation.py

echo "SMOKE_MVP_ALL_OK"
