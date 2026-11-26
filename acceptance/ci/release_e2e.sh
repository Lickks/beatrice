#!/usr/bin/env bash
# Run on 227 from an independent checkout of the exact release candidate.
set -euo pipefail
cd "$(dirname "$0")/../.."
sha=${1:-}
windows=${2:-}
if [[ ! "$sha" =~ ^[0-9a-f]{40}$ || $# -gt 2 || ( -n "$windows" && "$windows" != --require-windows ) ]]; then
  echo '用法：bash acceptance/ci/release_e2e.sh <候选提交完整 SHA> [--require-windows]' >&2
  exit 2
fi
lab=$HOME/beatrice-lab/repo
if [[ ! -d "$lab" || "$(pwd -P)" == "$(realpath "$lab")" || "$(git rev-parse HEAD)" != "$sha" || -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo '请从与候选提交一致且无未提交改动的独立检出运行。' >&2
  exit 2
fi
locks=$HOME/.beatrice-locks
reports=${ACC_RELEASE_REPORT_DIR:-$HOME/beatrice-release-e2e}
mkdir -p "$locks" "$reports"
out=$(mktemp -d "$(realpath "$reports")/${sha:0:10}.XXXXXX")
mkdir "$out/desktop"
echo "发版端到端报告目录：$out"
catalog_rc=0
python3 acceptance/check_cases.py >"$out/case-catalog.log" 2>&1 || catalog_rc=$?

export ACC_LOCK_OWNER=${ACC_LOCK_OWNER:-发版端到端 $sha}
export ACC_SUITE=
if [[ -f "$HOME/.config/beatrice-acc.env" ]]; then
  set -a
  source "$HOME/.config/beatrice-acc.env"
  set +a
fi
export ACC_CP_URL=http://10.0.9.227:8787
export npm_config_registry=${npm_config_registry:-http://10.0.9.226:4873}
export ELECTRON_MIRROR=${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}
unset PYTEST_ADDOPTS ACC_CASE ACC_SELFTEST_READY_HASH ACC_SELFTEST_READY_SELECTOR

lab_rc=75 desktop_rc=75 restore_rc=0
before=
desktop_locked=false
lab_locked=false
finish() {
  local rc=$?
  trap - EXIT
  if [[ "$lab_locked" == true ]]; then
    if [[ -n "$before" && "$(git -C "$lab" rev-parse HEAD)" != "$before" ]]; then
      ACC_LOCK_HELD=1 ACC_DEPLOY_REF="$before" sh acceptance/ci/lab_deploy.sh >"$out/restore.log" 2>&1 || restore_rc=$?
    fi
    rm -f "$locks/lab.owner"
  fi
  if [[ "$desktop_locked" == true ]]; then rm -f "$locks/linux-desktop.owner"; fi
  if ! python3 acceptance/ci/release_e2e_report.py "$out" "$sha" "$catalog_rc" "$lab_rc" "$desktop_rc" "$restore_rc" ${windows:+"$windows"}; then
    if [[ "$rc" == 0 ]]; then rc=1; fi
  fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
exec 8>>"$locks/linux-desktop.lock"
flock -w "${ACC_LOCK_WAIT:-1800}" 8 || exit 75
desktop_locked=true
printf '%s\n' "$ACC_LOCK_OWNER" >"$locks/linux-desktop.owner"
exec 9>>"$locks/lab.lock"
flock -w "${ACC_LOCK_WAIT:-1800}" 9 || exit 75
lab_locked=true
before=$(git -C "$lab" rev-parse HEAD)
printf '%s\n' "$ACC_LOCK_OWNER" >"$locks/lab.owner"

lab_rc=0
ACC_LOCK_HELD=1 ACC_DEPLOY_REF="$sha" ACC_RUN_TIMEOUT="${ACC_RUN_TIMEOUT:-4h}" \
  sh acceptance/ci/lab_deploy.sh . --junitxml="$out/lab.xml" >"$out/lab.log" 2>&1 || lab_rc=$?
if [[ "$lab_rc" == 0 || "$lab_rc" == 1 ]] && [[ -s "$out/lab.xml" && "$(git -C "$lab" rev-parse HEAD)" == "$sha" ]]; then
  desktop_rc=0
  ACC_RELEASE_LOCKS_HELD=1 ACC_LINUX_RELEASE_OUTPUT="$out/desktop" \
    bash acceptance/ci/linux_desktop_smoke.sh --release >"$out/desktop.log" 2>&1 || desktop_rc=$?
fi
