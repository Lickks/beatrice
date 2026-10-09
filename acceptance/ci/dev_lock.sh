#!/bin/sh
# 本机 Beatrice-dev 只有一份：重启它、跑桌面用例都经这把锁排队，流水线和会话手动跑一样。
# 用法：sh acceptance/ci/dev_lock.sh <命令...>；ACC_LOCK_OWNER 写上自己是谁（会话标题），排队的一方会看到。
# 等满 ACC_LOCK_WAIT 秒（默认 1800）仍拿不到就 exit 75：这是「没跑」，不是失败。
# Git Bash 没有 flock，用 mkdir 抢锁；持有进程退出或被杀，按 pid 判死后收回，不会残留。
set -u
lock=/c/Temp/beatrice-dev.lock
wait_s=${ACC_LOCK_WAIT:-1800}
mkdir -p "${lock%/*}"
deadline=$(($(date +%s) + wait_s))
said=
until mkdir "$lock" 2>/dev/null; do
  pid=$(cat "$lock/pid" 2>/dev/null || true)
  if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
    # ponytail: 两个等待者同时收回同一把死锁，有极小窗口误删对方刚抢到的锁；真撞上再改成 rename 收回
    echo "上一个持有者（pid $pid）已退出，收回锁" >&2
    rm -rf "$lock"
    continue
  fi
  if [ -z "$said" ]; then
    echo "Beatrice-dev 正被占用：$(cat "$lock/owner" 2>/dev/null || echo 未知)；排队等待，最多 ${wait_s} 秒" >&2
    said=1
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "等了 ${wait_s} 秒 Beatrice-dev 仍被占用，本次没跑" >&2
    exit 75
  fi
  sleep 5
done
echo $$ >"$lock/pid"
echo "${ACC_LOCK_OWNER:-${CI_JOB_URL:-未署名的手动运行}}（$(date '+%m-%d %H:%M') 起）" >"$lock/owner"
trap 'rm -rf "$lock"' EXIT
trap 'exit 130' INT TERM
export ACC_DEV_LOCK_HELD=1
"$@"
rc=$?
exit $rc
