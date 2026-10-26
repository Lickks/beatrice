#!/bin/sh
# 把测试机上的 lab 更新到最新的 Beatrice 并重建。
#   lab_deploy.sh                 只重建（手动用）
#   lab_deploy.sh <档名> <命令…>   重建后在 lab 检出里跑 <命令>，整段持有 lab 锁（流水线用）
# 流水线只验最新：Beatrice 是一条直线，最新提交包含所有更早的 push。几个会话连着 push 时，
# 先拿到锁的 job 测最新提交，后面的 job 发现这个提交在本档已经测绿就直接通过。
set -eu
locks="$HOME/.beatrice-locks"
mkdir -p "$locks"
if [ "${ACC_LOCK_HELD:-}" != 1 ]; then
  exec 9>>"$locks/lab.lock"
  if ! flock -n 9; then
    echo "lab 正被占用：$(cat "$locks/lab.owner" 2>/dev/null || echo 未知)；排队等待，最多 ${ACC_LOCK_WAIT:-1800} 秒" >&2
    flock -w "${ACC_LOCK_WAIT:-1800}" 9 || { echo "lab 一直被占用，本次没跑" >&2; exit 75; }
  fi
fi
suite="${1:-}"
[ $# -gt 0 ] && shift
echo "${CI_JOB_URL:-${ACC_LOCK_OWNER:-手动部署}}（$(date '+%m-%d %H:%M') 起，重建 lab${suite:+ 并跑 $suite}）" >"$locks/lab.owner"
cd "$HOME/beatrice-lab/repo"

# 锁在手里就没人在用 lab：停在别的分支只是没切回来的残留，直接切走；有未提交改动才可能是有人在手改，不替人丢。
if ! git diff --quiet HEAD; then
  echo "lab 检出有未提交改动，没部署：" >&2
  git status --short >&2
  exit 1
fi
git fetch -q origin Beatrice
sha=$(git rev-parse FETCH_HEAD)
[ -n "${CI_COMMIT_SHA:-}" ] && echo "本次提交 $(git rev-parse --short "$CI_COMMIT_SHA")，lab 验最新的 Beatrice $(git rev-parse --short "$sha")"
if [ -n "$suite" ] && [ "$(cat "$locks/lab.$suite.green" 2>/dev/null)" = "$sha" ]; then
  echo "$(git rev-parse --short "$sha") 的 $suite 档已经测绿，本次直接通过"
  exit 0
fi
git checkout -q --detach "$sha"

# team 分支会把 CP schema 升到更高版本，Beatrice 的 CP 遇到未来版本拒绝启动。team 多出的只是新表和带默认值的列，
# 旧代码不碰它们，把版本号退回 Beatrice 的即可；本来就是 Beatrice 时这条什么都不改。
want=$(grep -m1 '^SCHEMA_VERSION' server/control-plane/awb_cp/control_store.py | tr -dc 0-9)
docker exec beatrice-mysql sh -c "mysql -uroot -p\"\$MYSQL_ROOT_PASSWORD\" beatrice_control -e \"UPDATE schema_meta SET version=$want WHERE component='control-plane' AND version>$want\"" 2>/dev/null || true

docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab \
  up --build -d control-plane execution-node-a execution-node-b node-upgrade-target node-upgrader

for port in 8787 8789 8790; do
  i=0
  until curl -fsS -m 3 "http://127.0.0.1:$port/ready" >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -ge 90 ] && { echo "端口 $port 等 180 秒仍未就绪" >&2; exit 1; }
    sleep 2
  done
done
echo "lab 已部署到 $(git rev-parse --short HEAD)"
[ -z "$suite" ] && exit 0

rc=0
ACC_LOCK_HELD=1 "$@" || rc=$?
if [ "$rc" = 0 ]; then
  echo "$sha" >"$locks/lab.$suite.green"
else
  green=$(cat "$locks/lab.$suite.green" 2>/dev/null || true)
  if [ -n "$green" ] && git merge-base --is-ancestor "$green" "$sha" 2>/dev/null; then
    echo "$suite 档上次测绿在 $(git rev-parse --short "$green")，之后进来的提交：" >&2
    git log --oneline --no-merges "$green..$sha" >&2
  fi
fi
exit "$rc"
