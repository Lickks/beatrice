# Beatrice 数字员工协作 —— 领域词汇

人和数字员工在同一个团队空间里，围绕任务协作的领域模型。本文件只定义词汇，以及
Beatrice 与 Multica 不一样的地方，不含实现方案。

Beatrice 平台层的既有词汇（User、Workspace、Agent Session、cc-mgr、Execution Node 等）
见 [`docs/guides/术语表.md`](docs/guides/术语表.md)，本文件不重复，只在需要划清边界时引用。

## 设计蓝本：Multica

**协作能力的行为以 [Multica](https://github.com/multica-ai/multica) 为准。** 遇到本文件
没覆盖的问题——某个交互该怎么设计、某个边界该划在哪、某个概念该叫什么——先看
Multica 怎么做的，照着做；有充分理由偏离时，把理由记进 ADR。

- **先读文档**：<https://multica.ai/docs/zh>，本地同一份在
  `.multica-upstream/apps/docs/content/docs/*.zh.mdx`，目录顺序见同目录 `meta.zh.json`
- **再查源码**：`.multica-upstream/`（独立 clone，gitignore，不进历史，只读参照）。
  当前基线 `a790bc8c0`（2026-10-20）。跟进新版：在该目录 `git fetch && git checkout <新提交>`
  后更新此处版本号

按主题查阅的入口：

| 要设计什么 | 文档页 | 源码 |
|---|---|---|
| 对象全貌 | `concepts`、`how-multica-works` | — |
| 团队空间、成员与角色 | `workspaces`、`members-roles` | `server/migrations/001_init.up.sql` |
| 数字员工的配置与 Access | `agents`、`agents-create` | `server/internal/handler/agent_access.go` |
| 任务、状态、子任务与阶段 | `issues` | `server/internal/service/issue_trigger.go` |
| 项目与项目资源 | `projects`、`project-resources` | `server/migrations/065_project_resources.up.sql` |
| 触发、分配、@、回复路由、合并 | `triggering-agents`、`assigning-issues`、`comments`、`mentioning-agents` | `server/internal/handler/comment.go` |
| 运行、重试、超时、插话 | `tasks` | `server/internal/service/task.go`、`server/internal/handler/task_supplement.go` |
| 执行时给数字员工的说明与上下文 | `how-multica-works` | `server/internal/daemon/prompt.go`、`server/internal/daemon/execenv/runtime_config_sections.go` |
| 小队 | `squads` | `server/internal/handler/squad_briefing.go` |
| 工作流 | `workflows` | `server/internal/issueworkflow/` |
| 快捷操作、对话、自动化 | `quick-actions`、`chat`、`autopilots` | `server/internal/service/autopilot.go` |
| 收件箱与订阅 | `inbox` | `server/cmd/server/notification_listeners.go` |
| Skills | `skills` | `server/migrations/008_structured_skills.up.sql` |
| Git 代码托管集成 | `vcs-integration`、`github-integration` | — |

**只借鉴设计，不引入代码**，理由见 [ADR-0023](docs/adr/0023-数字员工协作照Multica自建.md)。

`.multica-upstream/` 内的 `CLAUDE.md` / `AGENTS.md` 是 Multica 自己的工程规矩，**不适用于本仓**。
不要在该目录内改文件，也不要在里面执行构建。

## 两种模式

**Solo / Team**

Beatrice 桌面分两种模式，中文界面对应「个人」「团队」，代码标识 `solo` / `team`：

- **Solo** —— 现有的个人会话，你自己在干活，保持现状。Solo 会话里的 AI 能以你本人身份操作你所在的团队空间（建任务、评论、附件、管员工 / 小队 / 技能 / 自动化 / 仓库 / MCP 配置库、建空间和拉人等，还没加入任何团队空间也能先让它建第一个，你在界面上能做的它都能做，权限和你自己操作一样，应用设置里可关）
- **Team** —— 团队协作，照 Multica：里面是一个个团队空间，人和数字员工围绕任务干活

不用 Personal：代码里 Personal Root 已指用户的隔离目录。

## 团队

**团队空间（Team Space）**

对应 Multica 的「工作区」。人和数字员工协作的范围，成员、任务、项目、数字员工的
使用授权、执行记录都属于某一个团队空间。

改叫「团队空间」，是因为「工作区（Workspace）」在 Beatrice 里已经指 agent 干活的
目录（术语表）。代码里也不要用 `workspace` 命名它。

**粒度由人决定，产品不规定。** 像建群一样：一个部门、一个大组、一个小组、一个项目，
都可以各建一个团队空间，谁需要谁建。团队空间内部是平的，不设大组 / 小组层级，跟
Multica 一致。空间之间完全隔离，任务和数字员工都不跨空间。

**成员与角色**

照 Multica：`owner` / `admin` / `member`。角色只管团队空间的设置和人员管理，
**不决定谁能让数字员工干活**——那由数字员工自己的 Access 决定。

Beatrice 没有邮件邀请，加成员就是从 Beatrice 现有用户里选人。

## 数字员工

**数字员工（Digital Employee）**

对应 Multica 的「智能体」。能被分配任务、被 @、能独立干活的成员。**一个数字员工只
属于一个团队空间**，跟 Multica 一致：团队之间的隔离因此直接落在「不同的 Linux 用户」上。

与 Multica 最大的不同：**数字员工是 Beatrice 上的一个用户，角色是 AI 而不是人**
（ADR-0006）。它不能登录，但有自己的节点归属、自己的工位、自己的额度、自己的
Linux 用户，干的活记在它自己名下。Multica 的智能体借用跑 daemon 那台电脑主人的
身份，Beatrice 不这样做。

它不是常驻进程，只在被触发时产生一次「运行」（ADR-0009）。

代码中的标识用 `employee`，避免与既有的 `agent` 混淆：仓库里 `agent` 已指 AI 引擎
种类（`claude-code` / `codex` / `pi`），`Agent Session` 已指节点上的会话实体，
`Worker` 已指 Orca 协同派生的会话。

**数字员工的配置**

照 Multica：名称、头像、描述（只展示，不进提示词）、指令（每次执行都带上）、
对话开场建议、Skills、Access、执行配置。

Beatrice 特有的一项：

- **引擎和模型** —— 替代 Multica 的「运行时 + 模型」。从 Server 模型目录里选，
  Claude Code 和 Codex 都要支持

没有权限档，也不审批，照 Multica 一律放行：Claude Code 用 `bypassPermissions`，
Codex 用完全访问。边界是数字员工自己的工位（独立 Linux 用户）和给了它哪些项目。

**所有者（Owner）**

对某个数字员工负责的人。初始是创建者，可以转交；转交只改所有者，工位、记忆、
额度、GitLab 账号、SSH 主机都不动。所有者被移出或离开团队空间时，他的数字员工照 Multica 归档，
还要用的由团队空间 owner / admin 恢复后转交。

所有者不为它的行为背书，也不给它权限。它在外部系统上的访问像新同事一样单独开
（ADR-0006）：公司 GitLab 用它自己的账号，令牌放在它的环境变量里；SSH 项目的远程
机器由所有者在它的配置页里登记，存在它自己的 `~/.ssh/` 下，和真人登记 SSH 主机是同一套。

**Access**

照 Multica 三档，决定谁能让它干活（分配、@、对话）：

| Access | 谁可以 |
|---|---|
| 仅自己（默认） | 只有所有者 |
| 指定成员 | 所有者和名单里的成员 |
| 整个团队空间 | 团队空间里所有成员 |

团队空间的 `owner` / `admin` 能看见、管理所有数字员工，但不能绕过 Access 让别人的
「仅自己」数字员工干活。数字员工触发数字员工时，按整条链最上游的那个人校验。
放进小队照 Multica（`memberCanWireAgent`）：普通成员只能放自己调得动的员工，owner / admin 能放任何员工；
给小队派活时仍按 leader 的 Access 校验派活的人。

**工位（Workspace）**

数字员工干活的地方，就是术语表定义的 Workspace，在它自己的 Personal Root 下。
数字员工之间的工位互相隔离，交换成果走 Git，与真人团队一致。
所有者和团队空间 owner / admin 可以以它的身份打开它的工位看文件、开终端，按项目、SSH 主机、
任务与对话分组；SSH 项目和它登记的 SSH 主机看的是远程机器。Multica 没有这一项，见 ADR-0028。

**运行时**

Beatrice 没有这个概念。Multica 的运行时是「哪台电脑在执行」；Beatrice 的数字员工
永远在它自己的归属节点上、以它自己的 Linux 用户执行，不需要人去绑电脑，也没有
「运行时离线」。

## 工作

**目标（Goal）**

团队空间里一个要长期推进的结果，比如「模块 A 验证签核」。和任务不同：任务交付完就结束，
目标一直推进到达成；为它拆了哪些任务、推进到哪一步，人随时看得见。Multica 没有，
Paperclip 有同名概念但只是一个标签，这里的形态是 Beatrice 自己定的（ADR-0026）。

- **关键结果** —— 怎样算达成，至少一条，每条有目标值和当前值（如「功能覆盖率 ≥ 95%」）。
  进度看关键结果，不看完成了几个任务；数字员工更新当前值必须附证据
- **负责人** —— 一个数字员工或小队，对整个目标负责：起草计划、拆任务和子目标、复盘。
  **提出人**是真人，确认计划、随时留言调方向、最后确认达成
- **复盘** —— 目标下有任务结束或阻塞、到了复盘间隔、有人留言时，负责人被唤醒，写一条
  进展汇报（关键结果变化、本轮成果、下一步、待拍板），再决定下一批任务
- **停滞** —— 连续几次复盘关键结果都没动，就停下来交给人，不许自顾自加任务；确认计划、继续、改委托单这类开工唤醒写的汇报不算复盘
- **子目标** —— 负责人可以把目标拆给别的数字员工或小队，按工作分层，不是按组织分层
- **委托单** —— 目标上的范围、约束、完成条件、停止条件（ADR-0029）。只写「要什么结果」就能建，其余由负责人
  起草、提出人确认计划时一并确认；改了就出新版本。约束里不许改的文件、额度上限、合并审批、SSH 主机名单是
  平台强制的，其余文字只提醒。完成条件 = 关键结果 + 检查（命令型由平台在节点上跑，人工型由人确认），
  至少一条才能开工
- **暂停** —— 平台按停止条件叫停：额度用完、连续最终失败、过截止日、改了不许改的文件，或员工
  `goal_question_ask` 停下来问。暂停期间目标和子目标下的运行都不派发，人点「继续」或回答问题才解除
- **合并** —— 数字员工不自己合进主分支，`merge_request_create` 让平台开 MR；目标要求审批时提出人在收件箱批准，
  平台再合并，合进去后叫醒负责人接着推进。员工能不能绕开，取决于 GitLab 上主分支有没有对它保护，平台查出来标在委托单上
- **自主档位** —— 计划要我确认 / 合并要我批 / 全自主，是「开工前确认计划」和「合并要审批」两个开关的组合

负责人为目标建的任务、这些任务的子任务，自动归到这个目标下。任务本身没有委托单。

**任务（Issue）**

照 Multica：一项要完成的工作，负责人可以是成员、数字员工或小队。7 个内置状态，
归入 4 个生命周期分类；`backlog` 不启动执行。

数字员工开始干活时标 `in_progress`，交付后标 `in_review`，**`done` 留给人确认**。
一次运行结束不等于任务完成。

**项目与项目资源**

照 Multica：项目把相关任务和它们共用的仓库、工作流组织在一起，描述会进入执行上下文。
一个目标可以跨多个项目。

项目资源和 Beatrice 的两种项目一致，替代 Multica 的「GitHub 仓库 / 本地目录」：

- **AWB 项目**（`awb://`）—— 数字员工工位里的一个项目目录，可以从 Git 仓库 clone、
  从本机文件夹上传，或者建一个空的。是 Git 仓库时照 Multica 的 worktree 模式：每个
  任务一条 `agent/<数字员工>/<任务>` 分支、一个独立 worktree，同一项目上的运行可以
  并发；不是 Git 仓库时照 `in_place` 模式，同一时间只跑一次运行，后到的排队
- **SSH 项目**（`ssh://host/dir`）—— 在 scratch 工位里干活，用 `beatrice_ssh` 操作
  那台远程机器。照 Multica 本地目录的 `in_place` 模式：同一个 SSH 项目同一时间只跑
  一次运行，后到的排队

AWB 项目永远在数字员工自己的工位里。别人自己的 AWB 项目它够不到，要用就走 Git
或上传一份（ADR-0006：数字员工以自己的身份执行）。

**评论、@、回复路由**

照 Multica：评论是协作和交付的通道。@数字员工 = 给它入队一次运行；不带 @ 的回复按
「回复谁 → 讨论里有谁 → 任务负责人」路由；以 `/note` 开头不触发任何数字员工；
`@all` 只通知人。纯文本 `@名字` 不算提及，只认编辑器里选中的结构化提及。

**运行（Run）**

数字员工的一次执行。照 Multica 的状态机：排队、领取、执行、完成 / 失败 / 取消，
临时故障自动重试，同一任务同一数字员工的后续运行接着上一次的会话。

Beatrice 的运行在 Server 上无人值守执行，发起的人关掉桌面也照样跑完。

**插话（Steer）**

照 Multica：数字员工正在干活时，人发的评论可以织进当前这一轮，不用等它干完。

**执行日志**

照 Multica：每次运行的工具调用、命令、报错都带时间戳，可回放。任务的评论区只放
进展和结果，过程在执行日志里；评论叫起来的运行在那一串里有个实时进度块，跑完就收。

**停止（Stop）**

团队空间里**任何成员**都能停一次运行，停止在任务动态里公开留痕（ADR-0007）。

**小队、工作流、快捷操作、对话、自动化、收件箱、Skills**

全部照 Multica，见对应文档页。差异只有：

- **对话** 是与某个数字员工的私人对话，只有创建者能读取，空间 owner / admin 也不能读取别人的对话。
  它用自己的身份、在自己的工位里干活。和 Beatrice 既有的个人会话不同：个人会话是你自己在干活。
  例外是团队空间的内置助手 Beatrice（ADR-0024 第 41 条）：它替谁干活就用谁的权限。
  对话的正文、思考、工具活动、结果和整轮改动与 Solo 共用完整流呈现；工具产生的文本和图片通过
  对话专属的只读副本预览。消息可按原生会话锚点编辑重发、回退或 fork；Team 的排队 / 引导、任务与
  项目引用 chip、提及与技能、附件和按对话保存的输入草稿仍按各自契约处理，员工 Access 与归档限制仍适用。
  逐轮文件撤销 / 恢复只作用于该轮已登记且可安全应用的文本补丁；有遗漏提示时仍可操作已捕获的可逆
  部分，不代表整轮所有写入都能撤销。不改消息或引擎上下文，与消息回退独立；fork 使用独立目录并复制
  继承的文件型媒体；SSH 项目只撤销 / 恢复 Server scratch 文件，不回退远端机器的写入。
  Team 对话没有权限卡和对话内模型选择器，任务执行日志仍是任务的共享记录。
  详见 ADR-0024 第 42 条
- **自动化** 的 webhook 触发器，在创建时就绑定执行方和执行内容，调用方只能填参数

**团队模板**

把一个团队空间里调好的数字员工、Skills、小队、项目骨架、自动化、目标骨架发布到全公司
模板库，别的团队空间一键装上。装就是新建，凭据、SSH 主机、项目资源、记忆不进模板。
Multica 没有，参照 Paperclip 的 Ready-Made Teams（ADR-0026）。

**记忆（Memory）**

数字员工默认用 Beatrice 记忆，和个人会话同一套：按项目分区，没有跨项目的全局层，
也没有管理界面；记忆存在 Server 上，数字员工的那份在它自己的工位里。Multica 没有
智能体自己写的记忆，这是偏离（ADR-0008）。同一任务再跑照 Multica 接回上次的会话，
团队经验写进 Skills。

## 与既有概念的边界

**团队空间 ≠ 工作区（Workspace）**

团队空间是多人协作的范围；工作区是 agent 干活的目录。一个数字员工的多个工作区
都在它自己的工位里，不属于任何团队空间。

**目标 ≠ 项目 ≠ 小队**

目标回答「要什么结果」，项目回答「在哪个仓库、按什么流程干」，小队回答「谁来干」。
一个目标可以跨项目，可以交给小队负责。

**任务 ≠ 会话**

会话（术语表「Agent Session」的桌面呈现）是一个人私有的、一来一回的对话；任务是
团队共享的工作记录，下面挂着多次运行。一次运行实体上是数字员工名下的一个 Agent
Session，但用户看到的是任务和执行日志，不是会话列表。

**数字员工 ≠ Worker**

Worker 是 Orca 协同里 Lead 派生的会话，随协同结束而消亡，只对 Lead 负责。
数字员工是长期存在的独立成员，不依附于任何人的会话。

**数字员工 ≠ subagent**

subagent 是 AI 引擎内部一次性的子任务执行体，用户不可见。数字员工是团队空间的
成员，有名字、有工位、有历史。
