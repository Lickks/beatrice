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
本地分支切换与从当前 HEAD 创建并检出、只读 Git 图谱、分支比较基准选择、提交历史与单提交
diff、split/unified diff、词级 diff、忽略空白、Markdown 与图片预览、复制
`git apply` 补丁。

分支切换对齐 ZCode 3.8.1 的受限口径：审查工具栏分支名和会话顶栏芯片共用同一套
pill；只列出本地 `refs/heads`，命令是 `git switch --no-guess`，创建用
`git switch --no-guess -c`。打开下拉只跑一次 `for-each-ref`，不先整页 `status`；
点分支立刻关菜单并改 pill，切完只带回 status，审查文件列表后台刷新。不删、不改名、
不 fetch、不点远程跟踪分支。未提交改动若不覆盖目标文件会跟着走；Git 报会覆盖时先
提交全部未提交改动再切。Agent 正在跑、SSH、device-link 不能切。托管 worktree 只切
当前这条工作树，切走 `cindy/<name>` 要确认，成功后改元数据。来源「分支」仍只负责
比较基准，不是 checkout。

Git 图谱对齐 ZCode 3.8.1：从分支 pill 底部打开只读对话框，一次
`git log HEAD --branches --tags --remotes` 画出泳道。点提交只看元数据，不开
diff，也不从图上 checkout。每页 50 条。窄栏从审查「更多」菜单进。SSH /
device-link / Agent 跑着也能看。

推送前的确认分两层：目标是仓库默认分支时，普通推送也先确认一次；分叉需要强制
推送时走 force-with-lease 确认，目标同时是默认分支就在同一个弹窗里说明，不叠
两次。默认分支判定离线完成——远端 HEAD、`init.defaultBranch`、惯例名，不查
forge API。

AI 生成提交信息只在用户点击时触发，diff 在 main 侧读取、脱敏并截断后才出。
本机与 SSH 会话用会话自己的供应商，AWB 会话走 Server 的 `model_oneshot` RPC
（桌面在 AWB 模式下没有模型凭证），token 用量以 `source=oneshot` 记进 operator 账。

没有的能力：删除/改名分支、从远程建本地跟踪分支、pull / fetch、merge / rebase /
stash、冲突解决、创建 PR。从图上 checkout 或打开单提交 diff 也不做。

AWB 会话的额外差异：

- 「打开文件」打开的是侧栏文件浏览器里的同一个 Server 文件，不是系统编辑器
- 丢弃未跟踪文件走 Server 侧 `git clean -fdq`，不删被 `.gitignore` 忽略的文件
- push 依赖 operator `$HOME/.ssh` 里的私钥；HTTPS 远端不可用（不允许交互式输入
  凭证）。提交需要工作区配好 `user.name` / `user.email`
- 打开审查只跑 `status` + 两次 `numstat`（可收成一批 `git_exec`），列表先出摘要；点文件再拉 patch。不按文件 `fs_stat`。流式中途不整页重拉。提交列表第一次打开「提交」子菜单才拉，只展示最近 100 条（对齐 ZCode 提交图默认页），更早的在菜单底部标明；扫过菜单不重刷、不挂 tooltip；「上一轮」也用摘要过滤，点文件再拉 patch。提交 / 分支在远程同样先出摘要，候选分支一次扫完，不按分支做 stale-risk 探测。选「分支」或换比较基准后不自动打开第一个文件，点文件才拉 patch。单文件超 1.5 万行 / 3 MiB / 8 MiB stdout 时出过大占位，不把整份 patch 丢进渲染进程。

Git 安全保存点（`client/apps/desktop/src/main/git-snapshot/`，agent 每轮改动后
自动打隐藏保存点用于回滚）只支持本机会话，AWB 模式下设置项隐藏。AWB Claude
会话的「回到此处」走 Claude Code 原生 checkpoint（cc-mgr `query/rewindFiles`），
不走这条 Git 保存点。SSH scratch 项目（`ssh://`）文件不在工作区，不开放 rewind。

## 与同类产品的差距

| 能力 | Beatrice | ZCode | Codex 桌面版 |
|---|---|---|---|
| 看 diff、暂存、丢弃、提交、推送 | ✅ | ✅ | ✅ |
| 创建 PR | ❌ | — | ✅ |
| 分支切换 / 分支管理 | 切换+从 HEAD 创建；不删不改名 | ✅ | ❌ |
| pull / fetch | ❌ | ✅ | ❌ |
| 提交图 / 分支树 | 只读图谱，点提交不看 diff | ✅ | ❌ |
| AI 生成提交信息 | ✅ | ✅ | — |
| 每轮 checkpoint 回滚 | 本机有；AWB Claude 有（SSH 项目除外） | ✅ | ✅ |
| merge / rebase / stash / 冲突解决 | ❌ | ❌ | ❌ |

主体能力与 Codex 桌面版同档；相比 ZCode 还差 pull。删除/改名分支、从远程建本地跟踪
分支也不做。

## 对齐计划

按顺序做：

1. **fetch 与快进式拉取。** 只做 fast-forward；不能快进时明确提示用户去终端处理，
   不隐式 merge。
2. **Codex / Pi 的 Git 安全保存点接到 `git_exec`。** 建立在批量 `git_exec` 之上——
   每轮对话都打快照，按单命令成本扛不住。Claude 不走这条。

**不做：** merge / rebase / stash / 冲突解决。冲突解决需要完整的三方合并 UI，做
不好比没有更危险；用户遇到冲突走内置终端。
