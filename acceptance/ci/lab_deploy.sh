#!/bin/sh
# 把测试机上的 lab 更新到本次提交并重建。lab 检出只跟随 Beatrice；
# 若有人手工把它切到了别的分支在验，直接失败，不替人切回去。
set -eu
cd "$HOME/beatrice-lab/repo"

branch=$(git rev-parse --abbrev-ref HEAD)
if [ "$branch" != "Beatrice" ]; then
  echo "lab 检出当前在分支 $branch（有人在用 lab 验别的分支），未部署。协调好后切回 Beatrice 再重跑。" >&2
  exit 1
fi
git fetch -q origin Beatrice
git merge --ff-only -q "$CI_COMMIT_SHA"

docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab \
  up --build -d control-plane execution-node-a execution-node-b

for port in 8788 8789 8790; do
  i=0
  until curl -fsS -m 3 "http://127.0.0.1:$port/ready" >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -ge 90 ] && { echo "端口 $port 等 180 秒仍未就绪" >&2; exit 1; }
    sleep 2
  done
done
echo "lab 已部署到 $(git rev-parse --short HEAD)"
