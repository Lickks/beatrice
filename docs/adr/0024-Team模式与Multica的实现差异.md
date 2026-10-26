# ADR-0024：Team 模式与 Multica 的实现差异

- 状态：Accepted（2026-10-24 用户拍板）
- 日期：2026-10-24
- 相关：ADR-0006（身份）、ADR-0007（交互）、ADR-0008（记忆）、ADR-0009（外部事件）、ADR-0023（照 Multica 自建）

## 背景

Team 模式按 ADR-0023 照 Multica 的设计在 AWB 内自建。建设过程中有一批地方没有照抄，原因分三类：
Beatrice 的形态不同（没有运行时、没有网页、数字员工是独立用户）、安全边界更严、或者照抄要的代价
不值。这份 ADR 逐条列出，每条写清「Multica 怎么做 / 我们怎么做 / 为什么」。

已经由更早的 ADR 或建设清单定下的差异（数字员工是不可登录的用户、所有者可转交、没有运行时、
项目资源换成 AWB / SSH 项目、工具走 MCP 不装 CLI、默认挂 Beatrice 记忆、停止任何成员可按）不再重复。

## 决定（逐条）

### 一、运行与执行

1. **实时推送带序号、断线按序号补漏。** Multica 的 WebSocket 不带序号，断线后整页重取。我们的
   SSE 每条事件带递增序号，重连带上最后的序号补齐；补不齐（超过 3 天保留期）才整页重取。
   原因：建设清单第 5 项明确要求「按序号补漏、断线重连」。
2. **长期说明不写进工作目录。** Multica 把 runtime brief 写进工作目录的 `CLAUDE.md` / `AGENTS.md`
   标记块。我们把它作为 Claude 的 system prompt 追加段、Codex 的 developerInstructions 传进去，
   不改仓库文件。原因：数字员工在 Git worktree 里干活，往仓库写文件会进它的提交或要求每个仓库
   都配 gitignore。
3. **团队空间 Skills 落在数字员工的用户级目录**（`~/.agents/skills/team-<slug>`，Claude 经
   `~/.claude/skills` 链接）。Multica 写进工作目录的 `.claude/skills` 或 `CODEX_HOME/skills`。
   原因：同上，不往仓库里写；挂载本来就是按数字员工生效。
4. **评论不走「先写文件再 --content-file 发」。** Multica 的说明要求先写文件防 shell 转义；
   MCP 参数是结构化字符串，没有转义问题，说明里删掉了这条。
5. **入队结果**：同一员工同一任务正有运行在跑时，新触发报 `deferred` 并排在后面；同一线程的
   排队运行合并。和 Multica 一致，差别在于 Multica 靠「完成后回放评论」产生跟进运行，我们直接
   插一条排队运行，效果相同、实现更简单。
6. **工作流交接的说明不放进 handoff_note**，只由每轮的 `[Project workflow]` 块带给数字员工，
   避免同一段话出现两遍（Multica 代码里也是这样，与其文档写法不同）。

### 二、权限与安全

7. **自动化 Webhook 的 token 只存哈希**，完整地址只在创建 / 重新生成时显示一次。Multica 随时可看
   明文。原因：URL 就是凭证，ADR-0009 要求它泄露的后果可控。
8. **GitLab 连接的 webhook secret 只存哈希；访问令牌明文存库**（Multica 加密存储）。原因：加密要给
   控制面配一把密钥，运维多管一份；用户拍板不加密。
9. **数字员工环境变量拒绝保留名**（`PATH`、`HOME`、`ANTHROPIC_*`、`CLAUDE_*`、`OPENAI_*`、`CODEX_*`、
   `AWB_*`、`BEATRICE_*` 等）。Multica 不拦。原因：这些能把平台凭证或执行环境改走。
10. **数字员工经工具改自己的配置时不能动 Access 和 MCP 配置**。Multica 允许 agent 以所有者身份改。
    原因：防被注入的员工给自己扩权。
11. **对话、别人的私有快捷操作等对外一律 404**（Multica 多为 403）。原因：和「团队空间外的人
    什么都看不到」同一口径，看不出它存在。
12. **小队：已归档的小队整体只读；leader 换人或小队归档后，在途运行不再按 leader 说明执行。**
    Multica 只拦重复归档、领取时不查归档。

### 三、成员与组织

13. **成员被移出团队空间时，他拥有的数字员工不归档**，从所有 Access 名单里去掉他，等管理员转交。
    Multica 会归档。原因：ADR-0006 不采用「所有者离开即停用」。
14. **成员选取**：没有邮件邀请，从 Beatrice 现有真人用户里搜索添加（建设清单已定），增加了候选人
    搜索接口。
15. **团队空间设置浅合并**（只改传来的键），Multica 整体替换。

### 四、细节上与 Multica 不同

16. **任务视图**（列表、看板、表格、泳道、甘特、保存的视图、批量操作、属性筛选）：已照 Multica 对齐
    （批量只改状态 / 优先级 / 负责人 / 删除、只回条数；在工作只算 running；看板按状态 / 负责人 / 项目 / 单选属性分列，
    列表始终按状态分组；表格列宽拖动、列重排、分组、层级缩进；属性筛选带运算符；保存的视图带 revision）。剩下的差别：
    - 属性筛选的运算符在查询串里是单独的 `property_op=<id>:<op>:<value>`（Multica 是 `properties` JSON）。
    - 表格的折叠状态（组、父任务）不持久化；Multica 存在本地视图配置里。
    - 合计行、甘特拖横条改日期不做：Multica 也没有（合计只有状态字段和算法函数、界面不出；甘特横条只读）。
17. **依赖、重复、交付物、搜索**：
    - 依赖：和 Multica 一样没有接口、界面和命令；Multica 那张没人读写的 `issue_dependency` 表我们不建。
    - 重复：和 Multica 一样，入口在任务详情状态选择器底部「标为重复」（已是重复时为「更改原任务」），数字员工经工具的 `duplicate_of` 标；侧栏「重复」区只在有重复关系时出现。原任务显示在侧栏而不是标题上方横幅，列表行不带「→ 原任务」标记。
    - 交付物不放 MR（照 Multica，MR 在自己的区块），多列本任务运行推出的分支（Multica 只在运行详情里显示分支）；侧栏列出全部文件，Multica 只列最新 3 张图和 4 个文件、其余进「查看全部」。
    - 全局搜索：和 Multica 一样是命令面板，页面、命令（新建任务 / 项目、复制编号、切主题）、团队空间切换在本地匹配，空查询列「新建任务」和最近看过的任务；任务（编号、标题、描述、评论）和项目按 Multica 的排序在服务端搜。Multica 先查浏览器里的本地索引、查不到才问服务端，我们直接问服务端；没有「成员」组（没有成员详情页）、「复制任务链接」（桌面端没有网页地址）、「收起 / 展开全部评论」，也不做拼音匹配。
18. **评论**：
    - 评论框是 Tiptap 富文本编辑器，但只有段落、换行和提及 chip；Multica 另有加粗、列表、代码块、表格、图片等格式和 Markdown 快捷输入（客户端没装 StarterKit / `@tiptap/markdown`），这些格式照旧手写 Markdown，发出后渲染。
    - 系统通知横幅只在 Team 模式下弹。
19. **Skills**：停用工位自带的 skill 和 Multica 一致（Claude 写 `skillOverrides` 加两条 `Skill(...)` 拒绝规则，Codex 写 `skills.config enabled=false`）。Multica 另对插件 skill 按插件 key 加拒绝规则，我们可停用的 skill 只来自用户级 skills 目录，没有插件 skill。
20. **自动化**：
    - 投递记录就是自动化运行表里 `source='webhook'` 的行（Multica 单独一张投递表、由后台 worker 派发）；重放接口不按 `Idempotency-Key` 去重。
    - 同一触发器每分钟派发超过 60 次直接回 429（Multica 先收下投递、推迟派发）。限流计数在进程内：Multica 配了 Redis 才跨实例共享，控制面单进程、不带 Redis。
    - 规则版本记在动态里（Multica 单独一张表），只给详情页列最近 20 条、带改动字段；不给运行记 `rule_version_id`、不做责任人归属。
21. **事件唤醒**：事件名（`task.*`）、任务 metadata 键值与 `issue.metadata_changed`、头部 chip 含 `child_done` 系统规则都和 Multica 一致。剩下的差别：
    - metadata / 属性事件里改动键的列表叫 `changed_keys`（Multica 叫 `changed_fields`）。
    - metadata 改动推的实时事件是 `issue:updated`（Multica 是 `issue_metadata:changed`）。
    - 没做任务详情里只读的「Metadata · N」弹窗和按 metadata 筛任务列表。
22. **代码托管只接 GitLab**（公司在用），不接 GitHub App / Forgejo / Gitea。
23. **用量**：费用照 Multica 按模型价目表估算（表抄自 Multica，在 `awb_cp/team/pricing.py`，Multica 上游改价要手动同步），但在服务端算好下发（Multica 在客户端算）。没搬「自定义价格」（Multica 存在浏览器本地、入口在运行时页）、Cursor 专用价目和 Gemini 显示名归一。网关目录里价目表没有的模型照 Multica 费用记 0、tokens 照计，只在任务用量里提示「没有维护价格」。

### 五、额度

24. **Beatrice 账号额度用完的运行到点自动重跑。** Multica 把额度失败交给人手动重试（要去充值）。
    Beatrice 的 5 小时额度到点自己重置，没有要人处理的事：跑到一半额度用完被节点叫停、或开跑前
    就没额度的运行，失败原因记 `quota.window_exhausted`，按报错里的恢复时刻排一条 `deferred` 重跑
    （拿不到恢复时刻就 15 分钟后再试），接着原会话、不占重试次数，任务保持进行中；所有者照旧收到
    一条额度用完的通知。自动化的「仅运行」照 Multica 不重跑。模型网关本身的余额 / 限流
    （`agent_error.provider_*`）仍照 Multica 不自动重试。用户 2026-10-26 拍板。

## 后果

用户 2026-10-24 拍板：

- 第 1–15 条保留（形态差异、比 Multica 严的安全口径、ADR-0006）。第 8 条不加密存令牌。
- 第 16–21、23 条按 Multica 对齐，上文只写对齐后还剩的差别。
- 第 22 条保留，只接 GitLab。
