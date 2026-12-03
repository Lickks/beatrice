#!/bin/sh
# 退出码 0 可通知，1 需协调部署，75 工位忙，2 探测配置错误。
set -eu
sha=${1:?missing batch SHA}
case ${2:?missing lock mode} in shared) flag=-s ;; exclusive) flag=-x ;; *) exit 2 ;; esac
locks="$HOME/.beatrice-locks"
if [ -n "${3:-}" ]; then
  [ "/proc/self/fd/$3" -ef "$locks/lab.lock" ] || exit 2
  flock "$flag" -n "$3" || exit 75
else
  exec 9>>"$locks/lab.lock"
  flock "$flag" -n 9 || exit 75
fi
actual=$(git -C "$HOME/beatrice-lab/repo" rev-parse HEAD) || exit 2
[ "$actual" = "$sha" ] && [ -r "$locks/lab.ready" ] || exit 1
ids=$(docker inspect -f '{{.Id}}' beatrice-control-plane beatrice-node-a beatrice-node-b) || exit 2
[ "$(cat "$locks/lab.ready")" = "$(printf '%s\n%s' "$ids" "$sha")" ] || exit 1
for port in 8787 8789 8790; do
  curl -fsS -m 3 -o /dev/null "http://127.0.0.1:$port/ready" || exit 1
done
