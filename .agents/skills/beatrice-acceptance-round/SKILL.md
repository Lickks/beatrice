---
name: beatrice-acceptance-round
description: 跑一轮 Beatrice 验收：把 lab 和本机 Beatrice-dev 更新到最新的 Beatrice，只跑上一轮验过之后新增 / 改动的 lab 和桌面用例，再按这批提交给用户一张验收清单。用户说「验收」「跑一轮验收」「验收轮」，或每晚定时任务触发时使用。
---

# Beatrice 验收轮

干活的会话只写代码、跑单测、写用例、push，不碰 lab 和 Beatrice-dev。所有改动攒到这里一起在真环境里验一次，lab 和 dev 只有这一轮在用，不会互相打断。

## 规矩

- 只验不修：不改产品代码、不改用例。用例红了，点名嫌疑提交交给用户
- 不杀 `Beatrice.exe`，不删别人的锁；排队是正常状态，exit 75 是「没跑」，不是失败
- 本机检出有未提交改动时停下报给用户。用户本机有透明加密，编辑器打开过的文件会被 git 当成已修改；不要自己 checkout 丢掉

## 步骤

### 1. lab：重建到最新，只跑改动的 lab 用例

先用 `host_exec`（`shell: 'gitbash'`）看 `cat /c/Temp/beatrice-dev.lock/owner; echo $(( $(date +%s) - $(stat -c %Y /c/Temp/beatrice-dev.lock) ))`（持有者和已占用的秒数）：有内容说明有人正在本机跑桌面用例或重启 dev，那些用例连着 lab，这时重建 lab 会把它们整轮打挂。占用不到 3 小时（10800 秒）就等它放锁再开始，隔几分钟看一次，等 30 分钟还占着就停下报告是谁占着。占用超过 3 小时的是残留，不用等：直接开始 lab，第 2 步的桌面脚本会强制收回这把锁。

用 `beatrice_ssh` 在主机「测试服务器02」后台跑（整轮可能超过单次调用的时限）。脚本取远端最新版本，lab 检出里那份可能还是旧的：

```bash
cd ~/beatrice-lab/repo && git fetch -q origin Beatrice && git show FETCH_HEAD:acceptance/ci/lab_deploy.sh > ~/.lab_deploy_round.sh
ACC_LOCK_OWNER="验收轮" ACC_SUITE=round ACC_LOCK_WAIT=3600 nohup sh ~/.lab_deploy_round.sh --changed > ~/acceptance-round.log 2>&1; echo "EXIT=$?" >> ~/acceptance-round.log &
```

隔一两分钟用 `ssh_read` 看 `~/acceptance-round.log`，直到出现 `EXIT=`。日志开头打印「本轮范围 <上一轮>..<本次>」和这批提交，后面记下来要用。

- `EXIT=0`：lab 这部分绿
- `EXIT=75`：lab 一直被占着，本轮没跑。整轮停下，报告是谁占着（日志里有）
- 其他：记下失败的用例名，继续做第 2 步（桌面要验的是同一个提交，lab 已经部署好了）

### 2. 桌面：更新本机、重启 dev、只跑改动的桌面用例

用 `host_exec`，`shell: 'gitbash'`，`detached: true`（整轮可能超过单次调用的上限），`cwd` 为 `D:\Document\项目管理系统\beatrice`。同样先取远端最新的脚本：

```bash
git fetch -q origin Beatrice && git show FETCH_HEAD:acceptance/ci/desktop_round.sh > /c/Temp/desktop_round.sh && { ACC_LOCK_OWNER="验收轮" sh /c/Temp/desktop_round.sh; echo "EXIT=$?"; } > /c/Temp/acceptance-round-desktop.log 2>&1
```

隔一两分钟用 `host_read` 看 `C:\Temp\acceptance-round-desktop.log`，直到出现 `EXIT=`。

它会 pull 到最新、按标准命令重启 `Beatrice-dev`、只跑上一轮验过之后新增 / 改动的桌面用例（周档不跑）。拿锁时遇到占用超过 3 小时的持有者，会杀掉它的进程树后收回（日志里有「强制收回」一行，汇报时带上是谁的锁）。退出码含义同上；「本机检出有未提交改动」按上面的规矩停下报告。

### 3. 验收清单

在开发工作区读第 1 步打印的范围：`git log --no-merges --format='%h %s%n%b' <上一轮>..<本次>`。按功能合并同一件事的多个提交，每条写：

- 这个功能是什么（用户能感觉到的话，不写文件名）
- 去哪儿点、怎么操作、应该看到什么；纯 Server 内部改动写「无感知」
- 对应的用例编号和这轮的结果

### 4. 汇报

只报四块：本轮范围（几个提交、从哪到哪）、用例结果（lab / 桌面各跑了哪些文件、几过几挂）、验收清单，以及这批提交在清单里新增了几条端到端用例（`git diff <上一轮>..<本次> -- acceptance/用例清单.md | grep -c '^+| [A-Z]-'`），各标的是哪个「为什么下层测不到」标签。有挂的，在最上面一行写清挂了哪条、嫌疑提交是哪几个。

定时任务里跑、而且本轮范围是空的（没有新提交）：调 `beatrice_scheduler` 的 `schedule_silence_current_run`，不打扰用户。

最后把本轮验到的提交（第 1 步打印的「本轮范围」右边那个）完整写进开发工作区：`git rev-parse <本次> > "$(git rev-parse --git-common-dir)/beatrice-acceptance-round.last"`。定时任务的前置检查（`scripts/schedule-checks/beatrice-acceptance-round.mjs`）拿它和远端比，没有新提交就跳过，不启动 agent。lab 或桌面因为占用、未提交改动没跑起来的那一轮不写，下次照样会跑。
