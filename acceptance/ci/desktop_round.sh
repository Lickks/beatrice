#!/bin/sh
# 本机验收入口：更新 Beatrice 后，只对新增或改动的桌面用例复用就绪的 Beatrice-dev。
# 用例跑完（有红也算）就记下这一轮验到的提交。lab 需先部署到同一提交。
# 检出不在 Beatrice 或有未提交改动时直接失败，不动用户的东西。
set -eu
APP="${ACC_APP_CHECKOUT:-/d/Document/项目管理系统/beatrice}"
# 下面的 merge 会改到正在执行的这份脚本；先换成临时副本再跑。
if [ -z "${ACC_ROUND_COPY:-}" ]; then
  tmp=$(mktemp)
  cp "$0" "$tmp"
  ACC_ROUND_COPY="$tmp" exec sh "$tmp" "$@"
fi
# 整段持锁，保证核对版本与执行用例使用同一个实例。
[ -n "${ACC_DEV_LOCK_HELD:-}" ] || ACC_LOCK_OWNER="${ACC_LOCK_OWNER:-验收轮}" exec sh "$APP/acceptance/ci/dev_lock.sh" sh "$0" "$@"
trap 'rm -f "$ACC_ROUND_COPY"' EXIT
state="${ACC_ROUND_STATE:-/c/Temp/beatrice-desktop-round.green}"
cd "$APP"

branch=$(git rev-parse --abbrev-ref HEAD)
if [ "$branch" != "Beatrice" ]; then
  echo "本机检出当前在分支 $branch，没跑。" >&2
  exit 1
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "本机检出有未提交改动，没跑：" >&2
  git status --short --untracked-files=no >&2
  exit 1
fi
git fetch -q origin Beatrice
git merge --ff-only -q FETCH_HEAD
sha=$(git rev-parse HEAD)
if [ -z "${ACC_ROUND_STATE:-}" ]; then
  state="$(git rev-parse --git-common-dir)/beatrice-acceptance-round.last"
fi
base=$(cat "$state" 2>/dev/null || true)
[ -n "$base" ] || { echo "没有上一轮验过的记录（$state），算不出本轮范围" >&2; exit 1; }
echo "本轮范围 $(git rev-parse --short "$base")..$(git rev-parse --short "$sha")"

files=$(git diff --name-only --diff-filter=AM "$base" "$sha" -- 'acceptance/desktop/*.test.mjs')
if [ -z "$files" ]; then
  echo "本轮没有新增 / 改动的桌面用例"
  echo "$sha" >"$state"
  exit 0
fi
node acceptance/ci/dev_renderer_check.mjs --check-current
echo "本轮跑这些桌面用例文件：" $files
rc=0
# shellcheck disable=SC2086 —— 文件名不含空格
bash acceptance/ci/desktop_test.sh $files || rc=$?
case "$rc" in 0 | 1) echo "$sha" >"$state" ;; esac
exit "$rc"
