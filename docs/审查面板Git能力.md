# 审查面板 Git 能力：现状与对齐计划

右侧栏「审查」标签页是 Beatrice 唯一的图形化 Git 入口。本文记录它现在有什么、
和同类产品差在哪、接下来打算补什么。

## 现状

三种会话走三条执行路径，UI 完全相同：

| 会话类型 | 执行方式 | 读 | 写 |
|---|---|---|---|
| 本机 | 控制端直接 spawn git | ✅ | ✅ |
| SSH | 远端只读 git 包装脚本 | ✅ | ❌ 只读 |
| AWB（Beatrice Server） | `git_exec` RPC，Server 上以 operator 身份跑 | ✅ | ✅ |

已有能力：来源切换（未暂存 / 已暂存 / 提交 / 分支 / 上一轮）、暂存与取消暂存、
丢弃（整文件与单 hunk）、提交、提交并推送、AI 生成提交信息、推送与强制推送、
分支比较基准选择、提交历史与单提交 diff、split/unified diff、词级 diff、
忽略空白、Markdown 与图片预览、复制 `git apply` 补丁。

推送前的确认分两层：目标是仓库默认分支时，普通推送也先确认一次；分叉需要强制
推送时走 force-with-lease 确认，目标同时是默认分支就在同一个弹窗里说明，不叠
两次。默认分支判定离线完成——远端 HEAD、`init.defaultBranch`、惯例名，不查
forge API。

AI 生成提交信息只在用户点击时触发，diff 在 main 侧读取、脱敏并截断后才出。
本机与 SSH 会话用会话自己的供应商，AWB 会话走 Server 的 `model_oneshot` RPC
（桌面在 AWB 模式下没有模型凭证），token 用量以 `source=oneshot` 记进 operator 账。

没有的能力：分支切换、pull / fetch、merge / rebase / stash、冲突解决、提交图、
创建 PR。

AWB 会话的额外差异：

- 「打开文件」打开的是侧栏文件浏览器里的同一个 Server 文件，不是系统编辑器
- 丢弃未跟踪文件走 Server 侧 `git clean -fdq`，不删被 `.gitignore` 忽略的文件
- push 依赖 operator `$HOME/.ssh` 里的私钥；HTTPS 远端不可用（不允许交互式输入
  凭证）。提交需要工作区配好 `user.name` / `user.email`
- 打开审查只跑 `status` + 两次 `numstat`（可收成一批 `git_exec`），列表先出摘要；点文件再拉 patch。不按文件 `fs_stat`。流式中途不整页重拉。提交列表第一次打开「提交」子菜单才拉，只展示最近 100 条（对齐 ZCode 提交图默认页），更早的在菜单底部标明；扫过菜单不重刷、不挂 tooltip；「上一轮」也用摘要过滤，点文件再拉 patch。提交 / 分支在远程同样先出摘要，候选分支一次扫完，不按分支做 stale-risk 探测。

Git 安全保存点（`client/apps/desktop/src/main/git-snapshot/`，agent 每轮改动后
自动打隐藏保存点用于回滚）只支持本机会话，AWB 模式下设置项隐藏。

## 与同类产品的差距

| 能力 | Beatrice | ZCode | Codex 桌面版 |
|---|---|---|---|
| 看 diff、暂存、丢弃、提交、推送 | ✅ | ✅ | ✅ |
| 创建 PR | ❌ | — | ✅ |
| 分支切换 / 分支管理 | ❌ | ✅ | ❌ |
| pull / fetch | ❌ | ✅ | ❌ |
| 提交图 / 分支树 | ❌ | ✅ | ❌ |
| AI 生成提交信息 | ✅ | ✅ | — |
| 每轮 checkpoint 回滚 | 本机有，AWB 没有 | ✅ | ✅ |
| merge / rebase / stash / 冲突解决 | ❌ | ❌ | ❌ |

主体能力与 Codex 桌面版同档；相比 ZCode 还差分支管理、pull 和提交图。

## 对齐计划

按顺序做：

1. **fetch 与快进式拉取。** 只做 fast-forward；不能快进时明确提示用户去终端处理，
   不隐式 merge。
2. **AWB 的每轮 checkpoint 回滚。** 把 Git 安全保存点接到 `git_exec`。建立在批量
   `git_exec` 之上——每轮对话都打快照，按单命令成本扛不住。

优先级低，观察需求再定：分支切换与分支管理（护栏比功能麻烦：会话运行中切分支会
换掉 agent 脚下的工作树，至少要限制成空闲时才允许，而 worktree 已经提供了更安全
的隔离路径）、提交图（纯读操作但 UI 成本高）。

**不做：** merge / rebase / stash / 冲突解决。冲突解决需要完整的三方合并 UI，做
不好比没有更危险；用户遇到冲突走内置终端。
