#!/usr/bin/env bash
# 227 开发自测。参数是已推送的完整 SHA 和本任务的桌面用例。
set -euo pipefail
cd "$(dirname "$0")/../.."
sha=${1:?请提供已推送的完整提交号}
shift
[[ "$sha" =~ ^[0-9a-f]{40}$ && $# -gt 0 ]] || exit 2
check_window=false
if [[ $# == 1 && "$1" == --check-window ]]; then
  check_window=true
  shift
fi
for file in "$@"; do [[ "$file" =~ ^acceptance/desktop/[[:alnum:]_.-]+\.test\.mjs$ ]] || exit 2; done
lab=$HOME/beatrice-lab/repo
state=$HOME/beatrice-desktop-linux/selftest
repo=$state/repo
locks=$HOME/.beatrice-locks
name=beatrice-selftest-$(id -u)
mkdir -p "$locks" "$state/runs"
exec 8>>"$locks/linux-desktop.lock"
flock -w "${ACC_LOCK_WAIT:-1800}" 8 || exit 75
exec 9>>"$locks/lab.lock"
flock -w "${ACC_LOCK_WAIT:-1800}" 9 || exit 75
echo "${ACC_LOCK_OWNER:-桌面开发自测} $sha" > "$locks/lab.owner"
restore=0
stop() {
  if docker container inspect "$name" >/dev/null 2>&1; then docker rm -f "$name" >/dev/null; fi
}
finish() {
  rc=$?
  trap - EXIT
  if (( rc )); then
    if [[ -n "${out:-}" ]]; then docker logs "$name" > "$out/client.log" 2>&1 || true; fi
    stop
  fi
  if (( restore )); then
    ACC_SELFTEST_KEEP_WINDOW=1 ACC_LOCK_HELD=1 ACC_DEPLOY_REF=Beatrice sh "$lab/acceptance/ci/lab_deploy.sh" || rc=1
  fi
  rm -f "$locks/lab.owner"
  exit "$rc"
}
trap finish EXIT
if [[ ! -d "$repo/.git" ]]; then
  GIT_LFS_SKIP_SMUDGE=1 git clone --no-checkout --reference-if-able "$lab" "$(git -C "$lab" remote get-url origin)" "$repo"
fi
for attempt in 1 2 3; do
  if git -C "$repo" fetch -q origin "$sha"; then break; fi
  (( attempt < 3 )) || exit 3
  sleep 5
done
[[ "$(git -C "$repo" rev-parse FETCH_HEAD)" == "$sha" ]]
old=$(cat "$state/sha" 2>/dev/null || true)
warm=false
if [[ "$old" =~ ^[0-9a-f]{40}$ ]] && [[ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null || true)" == true ]] &&
   git -C "$repo" diff --quiet "$old" "$sha" -- . ':(exclude)client/apps/desktop/src/renderer/**'; then
  warm=true
fi
if [[ $warm == false ]]; then stop; fi
GIT_LFS_SKIP_SMUDGE=1 git -C "$repo" checkout -q --detach "$sha"
git -C "$repo" diff --quiet HEAD
[[ "$(git -C "$repo" rev-parse HEAD)" == "$sha" ]]
for file in "$@"; do [[ -f "$repo/$file" ]] || exit 2; done
printf '%s\n' "$sha" > "$state/sha.new"
mv "$state/sha.new" "$state/sha"
if [[ "$(git -C "$lab" rev-parse HEAD)" != "$sha" ]]; then
  restore=1
  ACC_SELFTEST_KEEP_WINDOW=1 ACC_LOCK_HELD=1 ACC_DEPLOY_REF="$sha" sh "$lab/acceptance/ci/lab_deploy.sh"
fi
[[ "$(git -C "$lab" rev-parse HEAD)" == "$sha" ]]
out=$(mktemp -d "$state/runs/${sha:0:10}.XXXXXX")
echo "证据目录 $out"
image=beatrice-desktop-linux:acceptance
start() {
  local cache=$HOME/beatrice-desktop-linux/cache
  mkdir -p "$cache/electron-gyp"
  docker build -q -t "$image" --build-arg "NPM_REGISTRY=${npm_config_registry:-http://10.0.9.226:4873}" - < "$repo/acceptance/ci/Dockerfile.linux-desktop"
  docker run -d --init --name "$name" --user "$(id -u):$(id -g)" --shm-size 256m \
    -v "$PWD/acceptance/ci/linux_selftest_window.mjs:/opt/selftest-window.mjs:ro" \
    -v "$repo:/workspace" -v "$state:/selftest" -v "$cache:/cache" -v "$cache/electron-gyp:/tmp/.electron-gyp" -w /workspace \
    -e HOME=/tmp -e XDG_CACHE_HOME=/cache -e BUN_INSTALL_CACHE_DIR=/cache/bun \
    -e npm_config_registry="${npm_config_registry:-http://10.0.9.226:4873}" -e ELECTRON_MIRROR -e CI=1 \
    -e BEATRICE_SELFTEST_SHA_FILE=/selftest/sha -e ACC_APP_CHECKOUT=/workspace -e ACC_DEV_LOCK_DIR=/tmp/selftest.lock \
    -e ACC_CDP_URL=http://127.0.0.1:9222 -e ACC_CP_URL=http://10.0.9.227:8787 -e AWB_PRODUCT_MODE=1 \
    -e AWB_CONTROL_PLANE_URL=http://10.0.9.227:8787 -e LANGUAGE=zh_CN:zh -e XDT_DEV_SAFE_STORAGE_BASIC=1 \
    -e AWB_ACC_NO_BACKGROUND_THROTTLE=1 "$image" bash -ec '
      cd client
      npm_config_nodedir=/usr/local bun run install:deps
      node scripts/ensure-deps.mjs
      node scripts/ensure-dev-runtime-assets.mjs --sqlite-vec-only
      # Forge 从 app 的 node_modules 搜索 Electron，无法通过 bun.lock 定位 hoist 根。
      if [[ ! -e apps/desktop/node_modules/electron ]]; then
        mkdir -p apps/desktop/node_modules
        ln -s ../../../node_modules/electron apps/desktop/node_modules/electron
      fi
      exec dbus-run-session -- xvfb-run -a -s "-screen 0 1440x1000x24" bun run --filter desktop dev:remote --region=global --isolated=dev --no-sandbox
    '
}
probe() { docker exec "$name" node /opt/selftest-window.mjs "$sha" "$@"; }
began=$SECONDS
if [[ $warm == false ]] || ! probe; then
  stop
  start
  until probe > "$out/window.log" 2>&1; do
    [[ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" == true && $((SECONDS-began)) -lt 900 ]] || exit 3
    sleep 3
  done
  warm=false
fi
printf 'sha=%s warm=%s ready_seconds=%s\n' "$sha" "$warm" "$((SECONDS-began))" | tee "$out/version.txt"
inside=/selftest/runs/$(basename "$out")
if [[ $check_window == false ]]; then
  docker exec -e ACC_CASE -e ACC_USER -e ACC_PASSWORD -e ACC_ADMIN_TOKEN -e ACC_TEAM_MODEL -e ACC_REPORT_PATH="$inside/report.xml" \
    "$name" bash acceptance/ci/desktop_test.sh "$@"
fi
probe "$inside/ready.png"
docker stats --no-stream --format '{{.MemUsage}}' "$name" | tee "$out/idle-memory.txt"
# 计时器只回收本轮的实例；锁内检查防止误杀已接手的任务。
ln -sfn "$out" "$state/latest"
( exec 8>&- 9>&-; sleep 300
  flock "$locks/linux-desktop.lock" bash -c '
    if [[ "$(readlink "$1/latest")" == "$2" ]]; then docker rm -f "$3" >/dev/null 2>&1 || true; fi
  ' _ "$state" "$out" "$name"
) </dev/null >/dev/null 2>&1 &
