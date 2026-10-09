#!/bin/sh
# 把用户本机那份检出更新到本次提交，按标准命令重启 Beatrice-dev。
# 检出不在 Beatrice 或有未提交改动时直接失败，不动用户的东西。
set -eu
# 有会话正在 dev 上跑桌面用例时排队，等它跑完再重启。
[ -n "${ACC_DEV_LOCK_HELD:-}" ] || exec sh "$(dirname "$0")/dev_lock.sh" sh "$0" "$@"
APP="${ACC_APP_CHECKOUT:-/d/Document/项目管理系统/beatrice}"
cd "$APP"

branch=$(git rev-parse --abbrev-ref HEAD)
if [ "$branch" != "Beatrice" ]; then
  echo "本机检出当前在分支 $branch，未部署。" >&2
  exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "本机检出有未提交改动，未部署：" >&2
  git status --short >&2
  exit 1
fi
git fetch -q origin Beatrice
git merge --ff-only -q "$CI_COMMIT_SHA"

cd client
# AWB_ACC_NO_BACKGROUND_THROTTLE：dev 窗口被用户别的窗口盖住时不降速，免得用例偶发卡住。
AWB_PRODUCT_MODE=1 AWB_CONTROL_PLANE_URL="${ACC_CP_URL:-http://10.0.9.217:8788}" AWB_ACC_NO_BACKGROUND_THROTTLE=1 \
  bun run restart:desktop:remote --region=global --isolated=dev
