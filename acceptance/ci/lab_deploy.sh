#!/bin/sh
# 把测试机上的 lab 切到最新的 Beatrice 并重建，整段持有 lab 锁。
#   lab_deploy.sh                       只重建
#   lab_deploy.sh <pytest 参数…>         重建后在同一份检出里跑 acceptance/lab 的这些用例（会话收尾、每晚定时都走这里）
# 例：ACC_LOCK_OWNER="<会话标题>" sh ~/beatrice-lab/repo/acceptance/ci/lab_deploy.sh test_fs.py test_admin.py::test_x
# ACC_SUITE=<档名>（每晚 / 每周定时用）：这个提交在本档已经测绿就直接通过；测红时列出上次测绿之后进来的提交。
set -eu
# 重建会把 lab 检出切到别的提交，连带改掉正在执行的这份脚本；先换成临时副本再跑。
if [ -z "${ACC_DEPLOY_COPY:-}" ]; then
  tmp=$(mktemp)
  cp "$0" "$tmp"
  ACC_DEPLOY_COPY="$tmp" exec sh "$tmp" "$@"
fi
trap 'rm -f "$ACC_DEPLOY_COPY"' EXIT

locks="$HOME/.beatrice-locks"
mkdir -p "$locks"
if [ "${ACC_LOCK_HELD:-}" != 1 ]; then
  exec 9>>"$locks/lab.lock"
  if ! flock -n 9; then
    echo "lab 正被占用：$(cat "$locks/lab.owner" 2>/dev/null || echo 未知)；排队等待，最多 ${ACC_LOCK_WAIT:-1800} 秒" >&2
    flock -w "${ACC_LOCK_WAIT:-1800}" 9 || { echo "lab 一直被占用，本次没跑" >&2; exit 75; }
  fi
fi
suite="${ACC_SUITE:-}"
echo "${ACC_LOCK_OWNER:-${CI_JOB_URL:-手动部署}}（$(date '+%m-%d %H:%M') 起，重建 lab${1:+ 并跑用例}）" >"$locks/lab.owner"
cd "$HOME/beatrice-lab/repo"

# 锁在手里就没人在用 lab：停在别的分支只是没切回来的残留，直接切走；有未提交改动才可能是有人在手改，不替人丢。
if ! git diff --quiet HEAD; then
  echo "lab 检出有未提交改动，没部署：" >&2
  git status --short >&2
  exit 1
fi
git fetch -q origin Beatrice
sha=$(git rev-parse FETCH_HEAD)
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
[ $# -eq 0 ] && exit 0

rc=0
(cd acceptance/lab && ACC_LOCK_HELD=1 ACC_SWEEP="${ACC_SWEEP:-1}" \
  timeout "${ACC_RUN_TIMEOUT:-60m}" ~/acc-venv/bin/python -m pytest -p no:cacheprovider "$@") || rc=$?
[ -z "$suite" ] && exit "$rc"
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
