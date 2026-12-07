#!/usr/bin/env bash
# 227 开发自测。参数是已推送的完整 SHA 和本任务的桌面用例。
set -euo pipefail
cd "$(dirname "$0")/../.."
batch=0
if [[ ${1:-} == --batch ]]; then
  batch=1
  shift
fi
sha=${1:?请提供已推送的完整提交号}
shift
[[ "$sha" =~ ^[0-9a-f]{40}$ && $# -gt 0 ]] || exit 2
check_window=false
interactive=false
if [[ $# == 1 && "$1" == --interactive ]]; then
  [[ $batch == 1 && -n ${ACC_TEAM_INTERACTIVE_DIR:-} && ${ACC_TEAM_INTERACTIVE_SHA:-} == "$sha" &&
      -n ${ACC_TEAM_LINUX_DESKTOP_FD:-} && -n ${ACC_TEAM_LAB_FD:-} ]] || exit 2
  interactive=true
  check_window=true
  shift
fi
if [[ $# == 1 && "$1" == --check-window ]]; then
  check_window=true
  shift
fi
for file in "$@"; do [[ "$file" =~ ^acceptance/desktop/[[:alnum:]_.-]+\.test\.mjs$ ]] || exit 2; done
if [[ $check_window == true && -n "${ACC_SELFTEST_READY_HASH:-}${ACC_SELFTEST_READY_SELECTOR:-}" ]]; then
  echo '--check-window 只核对窗口，请在运行用例时设置业务页预热参数。' >&2
  exit 2
fi
if [[ -n "${ACC_SELFTEST_READY_HASH:-}${ACC_SELFTEST_READY_SELECTOR:-}" ]] &&
   [[ ${ACC_SELFTEST_READY_HASH:-} != '#/'* || -z ${ACC_SELFTEST_READY_SELECTOR:-} ]]; then
  echo '请同时提供 ACC_SELFTEST_READY_HASH（以 #/ 开头）和 ACC_SELFTEST_READY_SELECTOR。' >&2
  exit 2
fi
lab=$HOME/beatrice-lab/repo
task_network=${ACC_TASK_LAB_NETWORK:-}
task_id=${ACC_TASK_LAB_ID:-}
if (( batch )) && [[ -n "$task_network$task_id" ]]; then
  echo 'Team 批测只能使用已部署的批次 lab。' >&2
  exit 2
fi
keep_task_window=0
backend_sha=${ACC_TASK_LAB_BACKEND_SHA:-$sha}
cp_url=http://10.0.9.227:8787
client_labels=()
if [[ -n "$task_network$task_id" ]]; then
  if [[ -z "$task_network" || -z "$task_id" ]]; then
    echo '请同时提供 ACC_TASK_LAB_NETWORK 和 ACC_TASK_LAB_ID。' >&2
    exit 2
  fi
  if [[ $check_window == false && ( -z ${ACC_USER:-} || -z ${ACC_PASSWORD:-} || -z ${ACC_ADMIN_TOKEN:-} ) ]]; then
    echo '运行任务 lab 用例需要该环境的 ACC_USER、ACC_PASSWORD 和 ACC_ADMIN_TOKEN。' >&2
    exit 2
  fi
  docker_network=$(docker network inspect --format '{{.Internal}} {{index .Labels "beatrice.task-lab.id"}} {{index .Labels "beatrice.task-lab.sha"}} {{.Id}} {{index .Labels "beatrice.task-lab.run"}}' "$task_network") || exit 3
  read -r isolated actual_task actual_sha network_id task_run <<< "$docker_network"
  if [[ "$isolated" != true || "$actual_task" != "$task_id" || "$actual_sha" != "$backend_sha" || ! "$network_id" =~ ^[a-f0-9]{64}$ ]]; then
    echo '任务 lab 网络的隔离标记、任务 ID 或版本不匹配。' >&2
    exit 3
  fi
  cp_url=http://cp:8788
  client_labels=(--label "beatrice.task-lab.network=$network_id")
  if [[ "$task_run" =~ ^beatrice-task-[a-f0-9]{16}$ ]]; then
    client_labels+=(--label "beatrice.task-lab.run=$task_run")
    if [[ ${ACC_TASK_LAB_KEEP_WINDOW:-0} == 1 ]]; then keep_task_window=1; fi
  fi
fi
state=$HOME/beatrice-desktop-linux/selftest
locks=$HOME/.beatrice-locks
name=beatrice-selftest-$(id -u)
if [[ ${ACC_TASK_LAB_PEER:-0} == 1 ]]; then
  [[ -n "$task_network" && "$keep_task_window" == 1 && "$check_window" == true ]] || exit 2
  state=$state-peer
  name=$name-peer
fi
repo=$state/repo
mkdir -p "$locks" "$state/runs"
out=$(mktemp -d "$state/runs/${sha:0:10}.XXXXXX")
echo "证据目录 $out"
inside=/selftest/runs/$(basename "$out")
stage_log=$out/stages.tsv
printf 'stage\tseconds\texit_code\n' > "$stage_log"
stage=
restore=0
desktop_locked=0
lab_locked=0
task_client_started=0
window_reusable=0
window_touched=0
owner=${ACC_LOCK_OWNER:-桌面开发自测}

start_stage() { stage=$1; stage_start=$SECONDS; }
end_stage() {
  local row
  printf -v row '%s\t%s\t%s' "$stage" "$((SECONDS-stage_start))" "${1:-0}"
  printf '%s\n' "$row" | tee -a "$stage_log"
  stage=
}
wait_lock() {
  local fd=$1 lock=$2 owner_file=$3 holder
  if flock -n "$fd"; then return; fi
  holder=$(cat "$owner_file" 2>/dev/null || true)
  printf '等待 %s，占用者：%s\n' "$lock" "${holder:-未登记}"
  flock -w "${ACC_LOCK_WAIT:-1800}" "$fd" || return 75
}
stop() {
  if docker container inspect "$name" >/dev/null 2>&1; then docker rm -f "$name" >/dev/null; fi
}
task_network_ready() {
  local container status
  for container in "$@"; do
    printf 'client=%s expected_network=%s\n' "$container" "$network_id"
    docker inspect --format '{{range $name, $net := .NetworkSettings.Networks}}{{println $name $net.NetworkID $net.IPAddress}}{{end}}' "$container" || return 3
    docker exec "$container" getent hosts cp || true
    status=0
    docker exec "$container" curl -sS --connect-timeout 3 --max-time 5 -o /dev/null \
      -w 'http=%{http_code} remote=%{remote_ip} dns=%{time_namelookup} connect=%{time_connect} total=%{time_total}\n' \
      -f "$cp_url/ready" || status=$?
    printf 'curl_exit=%s\n' "$status"
    if (( status )); then return 3; fi
  done
}
finish() {
  local rc=$? restore_rc=0
  trap - EXIT
  if [[ -n "$stage" ]]; then end_stage "$rc"; fi
  if [[ $interactive == true && $window_touched == 1 ]]; then
    stop || rc=1
  elif (( (task_client_started && !window_reusable) || (rc && lab_locked && (!batch || (window_touched && !window_reusable))) )); then
    if (( rc )); then docker logs "$name" > "$out/client.log" 2>&1 || true; fi
    stop || rc=1
  fi
  if (( restore )); then
    start_stage restore_lab
    ACC_SELFTEST_KEEP_WINDOW=1 ACC_LOCK_HELD=1 ACC_DEPLOY_REF=Beatrice sh "$lab/acceptance/ci/lab_deploy.sh" || restore_rc=$?
    end_stage "$restore_rc"
    if (( restore_rc )); then rc=1; fi
  fi
  if (( lab_locked )); then rm -f "$locks/lab.owner"; fi
  if (( desktop_locked )); then rm -f "$locks/linux-desktop.owner"; fi
  exit "$rc"
}
trap finish EXIT
if [[ -n "$task_network" || $interactive == true ]]; then
  trap 'exit 130' INT
  trap 'exit 143' TERM
fi
if [[ -n "$task_network" ]]; then
  printf 'task=%s\nsha=%s\nnetwork=%s\n' "$task_id" "$sha" "$network_id" > "$out/task-lab.txt"
fi
start_stage desktop_lock
if [[ -n ${ACC_TEAM_LAB_FD:-} && -z ${ACC_TEAM_LINUX_DESKTOP_FD:-} ]]; then
  echo '桌面批测需要独占工位票。' >&2
  exit 2
fi
if [[ -n ${ACC_TEAM_LINUX_DESKTOP_FD:-} ]]; then
  [[ "/proc/self/fd/$ACC_TEAM_LINUX_DESKTOP_FD" -ef "$locks/linux-desktop.lock" ]]
  flock -n "$ACC_TEAM_LINUX_DESKTOP_FD"
else
  exec 8>>"$locks/linux-desktop.lock"
  wait_lock 8 linux-desktop "$locks/linux-desktop.owner"
fi
desktop_locked=1
printf '%s\n' "$owner" > "$locks/linux-desktop.owner"
end_stage
if [[ -z "$task_network" ]]; then
  start_stage lab_lock
  if [[ -n ${ACC_TEAM_LAB_FD:-} ]]; then
    [[ "/proc/self/fd/$ACC_TEAM_LAB_FD" -ef "$locks/lab.lock" ]]
    flock -n "$ACC_TEAM_LAB_FD"
  else
    exec 9>>"$locks/lab.lock"
    wait_lock 9 lab "$locks/lab.owner"
  fi
  lab_locked=1
  echo "$owner $sha" > "$locks/lab.owner"
  end_stage
fi
if (( batch )); then
  actual_lab=$(git -C "$lab" rev-parse HEAD)
  printf '227 lab 服务端实际提交：%s；目标批次：%s\n' "$actual_lab" "$sha"
  if [[ "$actual_lab" != "$sha" ]]; then
    echo '227 lab 已换版，请由队长重新核验批次。' >&2
    exit 3
  fi
  curl -fsS --max-time 10 "$cp_url/ready" >/dev/null
  export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
  rm -f "$state/latest"
fi
start_stage checkout
if [[ ! -d "$repo/.git" ]]; then
  GIT_LFS_SKIP_SMUDGE=1 git clone --no-checkout --reference-if-able "$lab" "$(git -C "$lab" remote get-url origin)" "$repo"
fi
if ! git -C "$repo" cat-file -e "$sha^{commit}" 2>/dev/null; then
  for attempt in 1 2 3; do
    if git -C "$repo" fetch -q origin "$sha"; then break; fi
    (( attempt < 3 )) || exit 3
    sleep 5
  done
  [[ "$(git -C "$repo" rev-parse FETCH_HEAD)" == "$sha" ]]
fi
if [[ -n "$task_network" ]]; then
  if [[ ! "$backend_sha" =~ ^[a-f0-9]{40}$ ]] ||
     ! git -C "$repo" diff --quiet "$backend_sha" "$sha" -- . ':(exclude)client/apps/desktop/src/**'; then
    echo '本次提交超出桌面源码范围，请创建与该提交匹配的新 lab。' >&2
    exit 3
  fi
  rm -f "$state/latest"
fi
old=$(cat "$state/sha" 2>/dev/null || true)
warm=false
window_network=$(docker inspect -f '{{index .Config.Labels "beatrice.task-lab.network"}}' "$name" 2>/dev/null || true)
if [[ "$window_network" == "<no value>" ]]; then window_network=; fi
if [[ "$window_network" == "${network_id:-}" &&
      ( -z "$task_network" || "$keep_task_window" == 1 ) &&
      "$old" =~ ^[a-f0-9]{40}$ ]] && [[ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null || true)" == true ]] &&
   git -C "$repo" diff --quiet "$old" "$sha" -- . ':(exclude)client/apps/desktop/src/renderer/**'; then
  warm=true
fi
window_touched=1
if [[ $warm == false ]]; then stop; fi
GIT_LFS_SKIP_SMUDGE=1 git -C "$repo" checkout -q --detach "$sha"
git -C "$repo" diff --quiet HEAD
[[ "$(git -C "$repo" rev-parse HEAD)" == "$sha" ]]
for file in "$@"; do [[ -f "$repo/$file" ]] || exit 2; done
if [[ -n "${ACC_SELFTEST_READY_HASH:-}" ]] && ! grep -q 'ACC_SELFTEST_READY_HASH' "$repo/acceptance/ci/desktop_test.sh"; then
  echo '目标提交的桌面用例入口尚不支持业务页预热。' >&2
  exit 2
fi
printf '%s\n' "$sha" > "$state/sha.new"
mv "$state/sha.new" "$state/sha"
end_stage
if [[ -z "$task_network" ]]; then
  start_stage deploy_lab
  if [[ "$(git -C "$lab" rev-parse HEAD)" != "$sha" ]]; then
    restore=1
    ACC_SELFTEST_KEEP_WINDOW=1 ACC_LOCK_HELD=1 ACC_DEPLOY_REF="$sha" sh "$lab/acceptance/ci/lab_deploy.sh"
  fi
  [[ "$(git -C "$lab" rev-parse HEAD)" == "$sha" ]]
  end_stage
fi
image=beatrice-desktop-linux:acceptance
start() {
  local cache=$HOME/beatrice-desktop-linux/cache
  mkdir -p "$cache/electron-gyp"
  docker build -q -t "$image" --build-arg "NPM_REGISTRY=${npm_config_registry:-http://10.0.9.226:4873}" - < "$repo/acceptance/ci/Dockerfile.linux-desktop"
  if [[ -n "$task_network" ]]; then task_client_started=1; fi
  docker run -d --init --name "$name" --user "$(id -u):$(id -g)" "${client_labels[@]}" \
    -v "$PWD/acceptance/ci/linux_selftest_window.mjs:/opt/selftest-window.mjs:ro" \
    -v "$repo:/workspace" -v "$state:/selftest" -v "$cache:/cache" -v "$cache/electron-gyp:/tmp/.electron-gyp" -w /workspace \
    -e HOME=/tmp -e XDG_CACHE_HOME=/cache -e BUN_INSTALL_CACHE_DIR=/cache/bun \
    -e npm_config_registry="${npm_config_registry:-http://10.0.9.226:4873}" -e ELECTRON_MIRROR -e CI=1 \
    -e BEATRICE_SELFTEST_SHA_FILE=/selftest/sha -e ACC_APP_CHECKOUT=/workspace -e ACC_DEV_LOCK_DIR=/tmp/selftest.lock \
    -e ACC_CDP_URL=http://127.0.0.1:9222 -e "ACC_CP_URL=$cp_url" -e AWB_PRODUCT_MODE=1 \
    -e "AWB_CONTROL_PLANE_URL=$cp_url" -e "ACC_TASK_LAB_GATE=${task_network:+$inside/task-network-ready}" -e LANGUAGE=zh_CN:zh -e XDT_DEV_SAFE_STORAGE_BASIC=1 \
    -e AWB_ACC_NO_BACKGROUND_THROTTLE=1 "$image" bash -ec '
      cd client
      if [[ -n "$ACC_TASK_LAB_GATE" ]]; then
        deadline=$((SECONDS+30))
        until [[ -f "$ACC_TASK_LAB_GATE" ]]; do
          (( SECONDS < deadline )) || { echo "任务 lab 网络未接入。" >&2; exit 3; }
          sleep 1
        done
        curl -fsS --max-time 10 "$ACC_CP_URL/ready" >/dev/null
      fi
      npm_config_nodedir=/usr/local bun run install:deps
      node scripts/ensure-deps.mjs
      node scripts/ensure-dev-runtime-assets.mjs --sqlite-vec-only
      # Forge 从 app 的 node_modules 搜索 Electron，无法通过 bun.lock 定位 hoist 根。
      if [[ ! -e apps/desktop/node_modules/electron ]]; then
        mkdir -p apps/desktop/node_modules
        ln -s ../../../node_modules/electron apps/desktop/node_modules/electron
      fi
      exec dbus-run-session -- xvfb-run -a -s "-screen 0 1440x1000x24" bun run --filter desktop dev:remote --region=global --isolated=dev --no-sandbox --disable-dev-shm-usage
    '
  if [[ -n "$task_network" ]]; then
    docker network connect "$network_id" "$name"
    touch "$out/task-network-ready"
  fi
}
probe() { docker exec "$name" node /opt/selftest-window.mjs "$sha" "$@"; }
start_stage window_ready
began=$SECONDS
if [[ $warm == false ]] || ! probe --refresh > "$out/window-reuse.log" 2>&1; then
  stop
  start
  until probe > "$out/window.log" 2>&1; do
    [[ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" == true && $((SECONDS-began)) -lt 900 ]] || exit 3
    sleep 3
  done
  warm=false
fi
if [[ "$keep_task_window" == 1 ]]; then window_reusable=1; fi
printf 'sha=%s warm=%s ready_seconds=%s\n' "$sha" "$warm" "$((SECONDS-began))" | tee "$out/version.txt"
end_stage
if (( batch )); then
  start_stage workbench_ready
  if ! docker exec -e ACC_USER -e ACC_PASSWORD -e ACC_TEAM_MODEL "$name" \
      node /opt/selftest-window.mjs "$sha" --workbench > "$out/workbench.log" 2>&1; then
    cat "$out/workbench.log" >&2
    exit 3
  fi
  window_reusable=1
  cat "$out/workbench.log"
  end_stage
fi
if [[ $interactive == true ]]; then
  start_stage interactive_desktop
  rm -f "$state/sha"
  container_id=$(docker inspect --format '{{.Id}}' "$name")
  python3 acceptance/ci/interactive_desktop.py serve "$ACC_TEAM_INTERACTIVE_DIR/cdp" --container "$container_id"
  end_stage
  exit 0
fi
if [[ $check_window == false ]]; then
  if [[ -n "$task_network" ]]; then
    start_stage task_network_ready
    clients=("$name")
    if [[ -n ${ACC_PEER_CDP_URL:-} ]]; then clients+=("$name-peer"); fi
    task_network_ready "${clients[@]}" > "$out/task-network-ready.log" 2>&1 || {
      cat "$out/task-network-ready.log" >&2
      exit 3
    }
    end_stage
  fi
  start_stage desktop_test
  if [[ -n ${ACC_PEER_CDP_URL:-} ]]; then
    docker exec "$name" curl -fsS --retry 3 --retry-connrefused --max-time 3 "$ACC_PEER_CDP_URL/json/version" >/dev/null
  fi
  rc=0
  docker exec -e ACC_SELFTEST_READY_HASH -e ACC_SELFTEST_READY_SELECTOR -e ACC_SELFTEST_STAGE_LOG="$inside/stages.tsv" \
    -e ACC_SELFTEST_WINDOW=/opt/selftest-window.mjs -e ACC_SELFTEST_SHA="$sha" -e ACC_CASE -e ACC_WEEKLY -e ACC_USER -e ACC_PASSWORD -e ACC_ADMIN_TOKEN -e ACC_TEAM_MODEL -e ACC_RECORD_INPUT -e ACC_PEER_CDP_URL -e ACC_REPORT_PATH="$inside/report.xml" \
    "$name" bash acceptance/ci/desktop_test.sh "$@" || rc=$?
  if (( rc )); then
    if [[ -n "$task_network" ]]; then
      task_network_ready "${clients[@]}" > "$out/task-network-after-failure.log" 2>&1 || true
    fi
    exit "$rc"
  fi
  end_stage
fi
probe "$inside/ready.png"
docker stats --no-stream --format '{{.MemUsage}}' "$name" | tee "$out/idle-memory.txt"
if [[ -n "$task_network" || $batch == 1 ]]; then exit 0; fi
# 计时器只回收本轮的实例；锁内检查防止误杀已接手的任务。
ln -sfn "$out" "$state/latest"
( exec 8>&- 9>&-; sleep 300
  flock "$locks/linux-desktop.lock" bash -c '
    if [[ "$(readlink "$1/latest")" == "$2" ]]; then docker rm -f "$3" >/dev/null 2>&1 || true; fi
  ' _ "$state" "$out" "$name"
) </dev/null >/dev/null 2>&1 &
