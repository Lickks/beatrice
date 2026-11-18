#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 ]]; then
  printf '用法：bash prepare-node-deployment.sh <控制面环境文件>\n' >&2
  exit 2
fi
[[ -r "$1" ]] || { printf '无法读取控制面环境文件。\n' >&2; exit 1; }
release_dir=$(cd "$(dirname "$0")" && pwd)
export BEATRICE_RELEASE_VERSION
BEATRICE_RELEASE_VERSION=$(<"$release_dir/VERSION")
archive="$release_dir/images/beatrice-execution-node-$BEATRICE_RELEASE_VERSION.tar"
[[ -s "$archive" && -s "$archive.sig" ]] || { printf '发布包缺少签名节点镜像。\n' >&2; exit 1; }
compose=(docker compose --project-name beatrice-node-deployment --env-file "$1"
  --file "$release_dir/node-upgrader.compose.yml")
"${compose[@]}" config --quiet
base_url=http://127.0.0.1:8788
curl --noproxy '*' --fail --silent --show-error --max-time 10 "$base_url/ready" >/dev/null

if [[ -z ${AWB_ADMIN_TOKEN:-} ]]; then
  read -r -s -p '控制面管理员口令：' AWB_ADMIN_TOKEN
  printf '\n'
fi
[[ -n "$AWB_ADMIN_TOKEN" && "$AWB_ADMIN_TOKEN" != *$'\n'* && "$AWB_ADMIN_TOKEN" != *$'\r'* ]] || {
  printf '管理员口令无效。\n' >&2
  exit 1
}
response=$(mktemp)
trap 'rm -f "$response"' EXIT
status=$(printf 'Authorization: Bearer %s\n' "$AWB_ADMIN_TOKEN" | curl --noproxy '*' --silent --show-error \
  --header @- --header "X-Release-Signature: $(<"$archive.sig")" \
  --upload-file "$archive" --output "$response" --write-out '%{http_code}' \
  "$base_url/admin/node-images/$BEATRICE_RELEASE_VERSION")
if [[ "$status" != 200 ]] && ! { [[ "$status" == 409 ]] && grep -q '"code":"image_exists"' "$response"; }; then
  printf '节点镜像入库失败（HTTP %s）。\n' "$status" >&2
  cat "$response" >&2
  exit 1
fi
unset AWB_ADMIN_TOKEN
"${compose[@]}" up -d
printf '已准备 %s 节点镜像并启动安装执行器。\n' "$BEATRICE_RELEASE_VERSION"
