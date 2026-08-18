# One-shot MVP automated acceptance (no Electron UI).
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

function Run-Step($Name, $Cmd) {
  Write-Host "==> $Name"
  Invoke-Expression $Cmd
  if ($LASTEXITCODE -ne 0) { throw "failed: $Name exit=$LASTEXITCODE" }
}

Run-Step "server smoke_fs" "python server/smoke_fs.py"
Run-Step "server smoke_turn" "python server/smoke_turn.py"
Run-Step "alice/bob dual" "python scripts/smoke_awb_alice_bob.py"
Run-Step "product mode C1/C2/C7" "node scripts/smoke_awb_product_mode.mjs"
Run-Step "phase5 hardening" "python scripts/smoke_awb_hardening.py"
Run-Step "admin api" "python scripts/smoke_admin_api.py"

Write-Host "SMOKE_MVP_ALL_OK"
