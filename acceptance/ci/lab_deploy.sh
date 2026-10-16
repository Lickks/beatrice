#!/bin/sh
# 把测试机上的 lab 更新到本次提交并重建；手动跑（没有 CI_COMMIT_SHA）就更新到最新的 Beatrice。lab 检出只跟随 Beatrice；
# 若有人手工把它切到了别的分支在验，直接失败，不替人切回去。
set -eu
# 先抢 lab 锁：有人正手动跑用例就等它跑完再重建（acceptance/lab/conftest.py 抢的是同一把）。
locks="$HOME/.beatrice-locks"
mkdir -p "$locks"
exec 9>>"$locks/lab.lock"
if ! flock -n 9; then
  echo "lab 正被占用：$(cat "$locks/lab.owner" 2>/dev/null || echo 未知)；排队等待，最多 ${ACC_LOCK_WAIT:-1800} 秒" >&2
  flock -w "${ACC_LOCK_WAIT:-1800}" 9 || { echo "lab 一直被占用，本次没部署" >&2; exit 75; }
fi
echo "${CI_JOB_URL:-手动部署}（$(date '+%m-%d %H:%M') 起，重建 lab）" >"$locks/lab.owner"
cd "$HOME/beatrice-lab/repo"

branch=$(git rev-parse --abbrev-ref HEAD)
if [ "$branch" != "Beatrice" ]; then
  echo "lab 检出当前在分支 $branch（有人在用 lab 验别的分支），未部署。协调好后切回 Beatrice 再重跑。" >&2
  exit 1
fi
git fetch -q origin Beatrice
git merge --ff-only -q "${CI_COMMIT_SHA:-FETCH_HEAD}"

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
