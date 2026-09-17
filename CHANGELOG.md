# Changelog

给开发和自己对账用。不进发布包，不给运维。

每次打客户端或服务端包之前，先在这里补一节并 commit，再打包。截止 commit 是打包那一刻的 HEAD，不是后来补 SHA256 的提交。

## 怎么写

1. 看上一版同产物的截止 commit。第一版写「无」。
2. `git log --oneline <上一版commit>..HEAD`，只整理能看懂的变化：功能、缺陷、表结构、部署注意。
3. 新版本节插到最上面，服务端与客户端写在同一版本下；只一端发版就只写一端。产物路径先写计划位置，SHA256 先空着。
4. commit 后再打包。
5. 打完把实际路径和 SHA256 补进这一节，再 commit 一次。

不要贴完整 `git log`。纯内部文档提交可以不写。Cindy 上游 tag 不要当 Beatrice 版本。客户端和服务端版本号可以不同步。

## 1.2.0

### 服务端与客户端 — 未发版

- 截止 commit：待打包时补
- 上一版：1.1.0

**登录凭证收成一枚**：

- 客户端原来持两枚凭证：一枚 30 天的 control token 专门用来换一枚 15 分钟的节点票，每 15 分钟换一次，换的时候旧 control token 当场作废。本版删掉 control_sessions 表与整条轮转链路，客户端只保存节点票本身，拿它直接换新票（`/auth/node-token` 路径不变）
- 节点票默认有效期 15 分钟 → 7 天（`AWB_NODE_ACCESS_TOKEN_TTL_SEC`），过期后还有 24 小时换票宽限（`AWB_NODE_ACCESS_REFRESH_GRACE_SEC`）；日常不再有周期刷新
- 新增「会话代数」（`users.session_epoch`）：登出、改密码、停用会 +1，该用户已发出的所有节点票立刻作废。此前登出只在 CP 侧生效，节点票要等自然过期；现在登出/改密码/停用都是即时生效
- 登出语义变为「该账号全设备退出」（逐设备登出需要的就是被删掉的那张会话表）
- 节点新增两个 401 码，客户端按码分流：`auth_assignment_stale`（跨节点迁移，自动换票续上）、`auth_session_revoked`（被登出/停用，不再重试、要求重新登录）

**表结构变更（CP 库，schema v9 → v10）**：

- `users` 加 `session_epoch`（会话代数）与 `last_login_at`（最近登录，管理端原从会话表算）
- 删 `control_sessions` 表
- **升级后所有已登录用户需要重新登录一次**（账号、密码、归属、工作区、会话数据都不受影响）
- 配套脚本 `deploy/production/sql/alter-control-1.1.0-to-1.2.0.sql`（已并入该区间脚本）；CP 应用启动也会自动补齐

### 客户端 — 未发版

- 登录态只保存一枚节点票；换票不再产生「旧票作废」的副作用
- 收到 `auth_session_revoked` 时不再尝试续期（换票救不回来），直接要求重新登录

## 1.1.0

### 服务端 — 2026-09-04

- 截止 commit：`2af4d676d`
- 上一版：`ad440f64a`（1.0.0）
- 产物：`release/1.1.0/server/beatrice-release-1.1.0.tar.gz`
- SHA256：`6d5597877bcfdbaa6e8d9a3dd14274fa7b8c061c2d21205d4de63d6fc45bba67`

相对上一版：

**模型分组**：

- 全局「停用模型」改成模型分组：建组、每组勾一批模型、账号挂到组上，客户端只看得到组里的模型。没挂组的账号走平台默认分组，没设默认分组就是目录全放行
- 模型属性（显示名覆盖、上下文窗口、档位、辅助模型标记）从 `runtime.config` 的 JSON 搬进 `models` 表，表是唯一事实
- 加默认分组，撤掉网关代理上的模型闸门
- 管理端模型分组独立成页，配置按「配一次 / 常动」拆开

**额度**：

- 按账号限制每一档 5 小时能处理的 token（输入 + 输出 + 缓存读 + 缓存写）。`NULL` 跟全局默认，`0` 不限，`>0` 该用户上限
- 管理端平台设置新增「token 额度」页
- 超额拒发改走 cc-mgr 自己的信封，客户端不再空等到超时；会话也不会留在「运行中」
- 辅助模型调用（起标题 / 摘要等）对用户隐身，不显示也不扣额度

**合规**：

- 官方安全分类器拦下一轮时记入 `compliance_hits`（只观测、不拦截；不存用户提问原文）
- 管理端可查谁触发了分类器；筛选选「全部」不再被当成近 7 天

**搜索、SSH、本机工具**：

- `fs_grep` 改用镜像里的 ripgrep，不再用 Python 遍历
- 文件树全文搜索接通 AWB 工作区与 SSH 项目；补上隐藏文件与单文件上限；工作区里有一个读不了的文件不再让整次搜索失败
- SSH 项目文件树支持上传，由管理端开关控制
- `ssh_grep` / `ssh_read` / `ssh_edit` 对齐本机原生工具并直接暴露；`ssh_tree` 支持 glob；补父目录创建和整文件覆盖保护
- `ssh_exec` 改跑常驻登录 shell、关掉 Nagle，上传下载走连接池并补真正的超时；sshd 通道满时排队等位，不再把并发命令直接打失败
- `host_exec` 改跑常驻外壳（约 252ms → 3ms）；新增 `host_glob` / `host_grep`

**其它修复**：

- git 探针改以 operator 身份跑，不再带 Server 环境
- 沙箱包装脚本强制 LF，修复节点启动自检 ENOENT
- 改 operator 显示名时写错列，存进去的是 `user_id`
- 用量页热力图共用一个 tooltip，服务端按 slim 口径少跑三条聚合
- 仓库按 CP / Node 部署角色重排目录（镜像构建入口不变）

**表结构变更（需要 ALTER）**：

- Control Plane 1.0.0 → 1.1.0：schema 版本 3 → 5。脚本 `deploy/production/sql/alter-control-1.0.0-to-1.1.0.sql`
- Node 1.0.0 → 1.1.0：schema 版本 2 → 3。`operators` 增加 `model_group_id`、`token_quota_5h`；新增 `compliance_hits`。脚本 `alter-node-1.0.0-to-1.1.0.sql`，**逐个 Node 库执行**
- 两份脚本都用 `information_schema` 判断后再执行，重复跑不报错；应用启动时也会自动做同样的升级。新环境不需要执行，`init-schema-*.sql` 已经是最新版
- 存量 `model_overrides` JSON 的数据搬迁由 CP 应用启动时自动完成（只补空缺、不覆盖已有值）

**升级注意**：

- 已有环境先跑上面两份 ALTER（或等应用启动自动升级），再 load 1.1.0 镜像
- 客户端与服务端建议同一批上线：额度拒发信封、模型分组过滤都是两端配对的。协议仍是 5，旧 1.0.0 客户端大概率还能连，但超额提示和模型可见范围会对不齐

### 客户端 — 2026-09-04

- 分支：`release/1.1.0`（从 `c34a03dfe` 拉出，不含主线 `Beatrice` 后续的 Codex 接入与上游追平）
- 截止 commit：本节所在提交（功能截止是 `42e5ff84b`，SSH 会话 resume 修复）
- 上一版：`ad440f64a`（1.0.0）
- 产物：`release/1.1.0/client/win32-x64/`
  - `beatrice-1.1.0-Setup.exe`（首次安装）SHA256：待打包后补
  - `beatrice-1.1.0-hotfix.zip`（热更新，管理端上传）SHA256：待打包后补
- 公告：`docs/release/发版公告-1.1.0.json`

相对上一版：

**搜索与索引**：

- 文件树全文搜索接通 AWB 工作区与 SSH 项目
- 聊天记录 FTS 换 trigram 分词，中文片段（以及夹在中文里的英文）终于搜得到
- 聊天记录语义索引开关对 AWB 用户放行

**额度**：

- 按账号限制每 5 小时 token 额度（服务端判定）
- 超额提示只显示中文说明，不带内部错误码；额度拒发后会话不再留在「运行中」
- 额度那行的读屏文案改成账号额度口径
- 辅助模型调用对用户隐身，不显示也不扣额度

**SSH / 本机工具**：

- SSH 项目的会话不再丢上下文：服务端的 Claude 进程被空闲回收（默认 30 分钟）或客户端重启后，下一条消息会带着原会话续聊，而不是静默开一条全新对话。此前只有 `awb://` 工作区的会话能续上，`ssh://` 项目整类漏掉，表现是等 5 小时额度恢复后回来，之前聊过的结论要重新说一遍。侧边对话分叉 SSH 项目宿主转录同样修好
- SSH 项目文件树支持上传，由管理端开关控制
- `ssh_grep` / `ssh_read` / `ssh_edit` 对齐本机原生工具；`host_glob` / `host_grep` 补齐
- 远程命令与传输走连接池、常驻外壳和真超时；通道满时排队而不是直接失败

**速度与稳定性**：

- 首条消息不再等 `workspace_list`，回车即出气泡；工作区列表改成纯事件驱动，切会话不再重拉，跨实例复用
- 桥心跳不再被定时器漂移误杀（此前一天可断线数百次）
- 终端桥补上心跳，半开连接不再让终端无声卡死
- socket 拆连接时的读错误不再杀掉整个 App
- 编辑重发改由 main 侧权威停止，不再靠界面猜 turn 已停

**文件名与跳转**：

- 附件上传到工作区、hook 收到的附件都保留原文件名
- 复制图片/视频到剪贴板不再带缓存内部文件名
- 会话导出 HTML 用会话标题命名
- 导出/定位远程文件不再带一串随机前缀
- `/jump-session` 接受任务链接，不再只认裸 session id
- 聊天里点工作区外的文件不再一律拒绝
- `send_to_session` 的 `working_dir` 在 Beatrice 里恢复可用

**其它**：

- 定时任务不再按本机供应商目录判模型可用性；前置检查脚本在 AWB 工作区真的执行
- 消息流后台命令卡展开后显示命令原文
- 上下文容量悬浮卡跟随主题配色
- 删掉设置页重复的输入框推荐提示词开关
- 补掉服务端目录重排在 `client/` 里留下的死引用

**表结构变更（客户端本地库）**：

- 新增迁移 `0095_trigram_messages_fts`：`messages_fts` 分词器从 porter unicode61 换成 trigram，并全量重建索引。短于 3 字符的查询片段无法命中。由 migrationRunner 自动执行，用户无需操作

**升级注意**：

- 与服务端 1.1.0 同一批上线。旧客户端连新服务端时，超额提示和模型分组过滤会对不齐
- 本地 FTS 重建在历史消息多的机器上，第一次启动会多花一点时间

## 1.0.0

### 服务端 — 2026-09-01

- 截止 commit：`ad440f64a`
- 上一版：`e281cfa2d`（0.3.0）
- 产物：`release/1.0.0/server/beatrice-release-1.0.0.tar.gz`
- SHA256：`82035d4129dbc7b95eb05dae2a19a6f883e2815659a829ca7c4b380543870920`

相对上一版：

**cc-mgr 与协议**：

- **cc-mgr 协议 3 → 5，bundle 0.0.21 → 0.0.25**：`0.0.22` 新增 capability 路由的两个 hook、`AskUserQuestion` 按精确名放行；`0.0.23` 把 MCP server 名 `cindy_memory` 改成 `beatrice_memory` 并加进 `CALLBACK_MCP_SERVERS`；`0.0.24` 再把 `beatrice_scheduler` / `beatrice_helper` / `beatrice_docs` 也加进回连名单，并补一条断言钉住这份名单（漏加漏删都是没有报错的空壳）；`0.0.25` 对应 `query/start` 增加 `captureFileChanges`（协议 5）。**旧 daemon 会拒掉新 guard，客户端和服务端必须同一批上线**，不能只更一边
- `ccmgr.py` 的 `_PROTOCOL_VERSION` 跟到 5。此前 TS 侧升版时它没跟，线上跑旧 bundle 时恰好配对所以看不出来；重 build 镜像后就会 `INVALID_PROTOCOL_VERSION`，新会话全部 `LAZY_CREATE_FAILED`。已加守卫测试盯住这个等式（`server/tests/test_ccmgr.py`），两边再漂会在提交期就红
- 三个内置 MCP server 改名为 `beatrice_` 前缀，`beatrice_issue` 从 helper 里拆成独立 server，`get_capabilities` 按 Beatrice 实际情况重写；工具面上残留的 Cindy 字样一并清掉

**模型与订阅**：

- 新增一次性推理 RPC `model_oneshot`：起标题 / 任务摘要 / `/help` 路由 / hook 脚本 / Auto 审阅从客户端搬到 Server 执行，平台凭据只在 Server 侧使用。候选链按网关实时清单排，不会撞死在一个供不出来的模型上；模型别名按档位分，sonnet/opus 不再落到轻量档
- 移除「默认模型」这个概念（网关清单即事实），移除订阅默认模型与平台默认权限档
- 管理端可停用模型：客户端 `model_list` / `agent_capabilities` / 辅助模型只拿启用的，管理端目录仍列全量以便重新启用；停用的模型不再被别名路由和碎活选中
- 订阅刷新改为委托官方 CLI，不再自己发 token 请求；判据改为 access token 换代。此前的自发请求路线已对齐官方 UA 并加失败退避，本版整条替换
- 切认证模式不再展示另一模式的模型目录；网关模型清单缓存不再被 `list_models` 就地污染
- 一次性推理限流与 RPC 限流整体移除，`rate_limit.py` 删除

**沙箱与工具**：

- 交互终端沙箱收窄到单个工作区；tmpfs HOME 里补出可写 TMPDIR、挂回 operator 自己的 dotfile 与 `~/.bashrc`
- 沙箱挂裁剪过的 passwd/group，堵住租户枚举
- 终端不再回显 `cd`，`ssh_exec` 增加 login 开关并在描述里给出长任务后台跑的配方
- `host_exec` 默认外壳改为 PowerShell，收成 default / gitbash 两档；`beatrice_host` 补齐文件读写工具
- SSH 项目支持文件下载；SSH 项目的对话框附件传到会话自己的工作区
- GitLab issue 描述显示用户名而不是用户 id

**管理端**：

- 新增「客户端日志」页：用户点「上传日志」拿到编号，管理员输入编号即可在线看、下载成 `.jsonl`。日志落在收到它的那个节点上，查询对所有节点扇出再按接收时间归并，单节点失败不影响其余节点的结果；编号查询容忍大小写与缺失连字符
- 用量页：默认看当天并按 24 小时柱（此前按小时趋势全是 0）、新增缓存命中率卡、KPI 从 9 张平卡改成 3 大卡 + 一条构成横条
- 节点详情展示 Claude 订阅余量；节点会话列表分页，不再一次拉全量
- 辅助模型配置拆成独立一块，不再跟着「保存认证设置」走
- 移除节点维护状态开关；静态入口同步到认证模式隔离构建

**用量统计**：

- 按模型分开记（一轮里子 agent 常跑主线之外的模型），轮次统计按新增的 `turn_group` 去重；SSH 会话与被限流的上报不再丢

**表结构变更（需要 ALTER）**：

- Control Plane v2 → v3：删掉从无写入方的 `nodes.maintenance`。脚本 `deploy/production/sql/alter-control-0.3.0-to-1.0.0.sql`
- Node 0.3.0 → 1.0.0：新增 `schema_meta`；`turns` 的 `input_text` 改名 `note`，删 `output_text` / `error`；新增 `turn_group`。脚本 `alter-node-0.3.0-to-1.0.0.sql`，**逐个 Node 库执行**
- 两份脚本都用 `information_schema` 判断后再执行，重复跑不报错；应用启动时也会自动做同样的升级，脚本用于 DBA 自行控制变更的现场。新环境不需要执行，`init-schema-*.sql` 已经是最新版

### 客户端 — 2026-09-01

- 截止 commit：`ad440f64a`
- 上一版：`e281cfa2d`（0.3.0）
- 产物：`release/1.0.0/client/win32-x64/`
  - `beatrice-1.0.0-Setup.exe`（首次安装）SHA256：`22ba93ae20ca7b0295d17df3caa2f6b97c52963d4f71e0df7032e5be944feee8`
  - `beatrice-1.0.0-hotfix.zip`（热更新，管理端上传）SHA256：`f5f3e3b7b9190456861236bd2ad2d0797c88453813af5800bd1c21c65a84e160`
- 公告：`docs/release/发版公告-1.0.0.json`

相对上一版（本版主体是挑合 Cindy 上游 **A 档 51 + B 档 61 + C 档 25 个 PR**，详见 `docs/guides/Cindy上游接入手册.md` 接入历史）：

**A 档 51 条**：

- 界面换成上游 2026-08 配色：浅色改暖象牙底，暗色改中性近黑
- 登录后白屏修复：启动时的附件清扫不再阻塞主界面（大库上曾卡几十秒，现为 0ms）
- 侧栏任务永久转圈修复：后台任务终态迟到时 60 秒兜底收口
- 回答被网关退化成空响应时纳入自动续跑，不再直接中断
- Claude 模型的工具循环护栏（以前只覆盖 DeepSeek），并按子任务独立计数
- 切走会话再切回不再重复加载同一页历史；外部注入的消息不再把视图拽到底部
- 删消息与跳转时滚动位置更稳；「跳到底部」按钮不再与计划模式条重叠
- 消息导航条支持拖拽 scrub，预览改取本轮最终回答
- 任务卡「工作 N 秒」改从本轮开场计时，数值不再偏短
- Windows：主窗控件贴边、含 .md 目录发卡、进程扫描导致的偶发崩溃、右侧栏浏览器 favicon 死循环
- 模型下拉：换过模型后思考档 / Fast 面板打不开的回归；换模选择会被下次新建对话沿用
- 自动化任务：来源切回默认能真正清除、模板卡排期文案本地化、侧栏分组默认收起
- 支持 Obsidian `![[图片]]` 预览；模型写错的公式不再被染成错误红
- 安全：堵住经 .env / 符号链接 / 输入重定向绕过审批读凭证；auto-review 的 shell 判定收紧；Review 新鲜度改用 git 索引指纹；记忆库身份未就绪时 fail-closed
- Claude 提交代码不再自动写 `Co-Authored-By: Claude`

**B 档 61 条**——侧栏是本档改动最大的一块（46 条）：

- 侧栏改版：项目行与散排「对话」混排成一个列表；新增列表视图，老用户升级后仍保持文字视图不变
- 侧栏「整理菜单」：空白处右键可开、改点击展开、选项加行首图标、勾选筛选后不再收起、不作用于置顶区
- 排序：优先级改四档（等你处理 > 未读 > 运行中 > 其余）；删掉「最早优先」，时间档改称「按时间排序」
- 侧栏搜索整线：进出搜索不跳动、指针未松开不还原、换词回顶、结果补来源标签、搜索态拦右键
- 任务信息槽按勾选顺序显示，文字模式按内容收缩不再常驻 56px；PR 徽标改状态 icon + 号码
- **远端会话运行时左侧 vendor 图标会呼吸**（以前完全没有，AWB 全是远端会话）
- 折叠项目按整组子任务汇总出状态点；定时任务分组收起时露出未处理告警；自动任务失败红点可消，系统中止不再粘红
- 「从侧栏移除」的项目，重新选中该目录时自动恢复
- 输入框：发送后立即清空、不再与气泡重叠；快速切任务草稿不串号；`/plan` 切换保住草稿
- 消息流：发送后自动跟随最新、滚回底部恢复贴底、删靠前消息锚点稳定、流式淡入不再出现透明空洞、步骤胶囊避让底部导航与计划详情浮层
- 图片附件改原生 base64 内联，**AWB 会话也生效**（此前远端一律走不到内联分支）
- **新增文档能力**：任意任务直出 PDF / Word / PPT / Excel，走 fsBridge 落到 Server 工作区
- 会话队列查看（cindy_helper）+ 审批派发补 toolUseId
- Review 授权与中断整套收尾：独立确认窗；Auto 审阅故障时确认卡未送达不再错报成「用户拒绝」
- `/issue` 公开反馈强制勾选隐私确认；确认卡补 harness 与当轮 modelId
- 多租户隔离：聊天嵌入开关、模型可见性按账号隔离；账号边界 teardown 时 dispose GoalController；同 operator 重新 attach 后恢复模型就绪门闩
- 大库写路径优化：FTS 触发器加 role 过滤、写完不整行回读、tool_result 截 8KB；FTS 建稳定整数 rowid 映射去掉全表扫描
- 并发 `sessions:list` 合并单飞；启动期不再全盘扫附件与图片孤儿，改成设置页「存储管理」清理入口
- 设置页顶栏收成与聊天同高的 46px
- 五语翻译补全（45 文件）

**C 档 25 条**——侧栏排序与会话层修复是主要面：

- 侧栏排序：优先级档加「看完再置顶」，正在看的任务读完不会立刻跳档；项目顺序从任务排序里拆成独立维度；刚发送的任务立刻按「运行中」排，不用等回包
- 侧栏 PR 徽标按行底色取色并打未解决角点；浅色侧栏玻璃遮盖 0.90 → 0.85
- 发送后聊天区继续跟随最新消息；侧栏任务预览在回合结束后不再跳回上一轮
- 提问卡在 turn 结束后仍可作答；暂停回复不再重复持久化
- 流中断不再误报成 "OpenAI API error"；图片附件保留 Host 管理 URI
- 工具循环护栏改按每个 sidechain 的实际模型判定：修掉裸 `deepseek-v4-flash` 不生效、Claude 主会话挂异模型子代理被误判成硬中断
- 审查面板来源统一成一份可持久化状态，切走再回来记得看的是哪一档、哪个文件
- 历史消息快照下提交 / 推送 / 丢弃 hunk 全部置灰并给出原因，不再对着当前磁盘写
- 输入框推荐提示词：一轮回复结束且输入框空着时浮出下一句建议，按 Tab 或点右侧徽标采用；设置项默认开启
- 隔离实例落在正式 profile 时启动即拒绝；`DEVICE_MISMATCH` 只登出本进程，不删盘

**AWB 专项（不是上游内容）**：

新增能力：

- **侧边对话**：主任务跑到一半想岔开问一句时，在右侧栏开一条独立任务，主任务不受影响。`+` 与 `/side` 两个入口，继承宿主会话的项目、工作目录、模型、权限与来源，AWB 与 SSH 项目都覆盖；顶部标出「承接自：<主任务>」。后续版本带上了主任务上下文
- **AWB 会话接通自动化任务、会话查询与文档工坊**：此前远端会话只有 5 个工具，看不到调度器、看不到自己的其它会话、也出不了文档——不是产品决策，是这三个 server 是 in-process SDK MCP、跨不了进程被过滤掉了。现在走回连名单透传回桌面执行。建 / 改 / 删定时任务从整站可信里移出（会在用户不在场时反复执行并烧 token），只读查询仍免批
- **AWB 会话接通 Beatrice 记忆**（`cindy_memory` → `beatrice_memory`）；Maker Memory 开启时真正关掉原生 auto-memory，AWB / `ssh://` 会话也认手动关掉的 Claude Code 记忆开关
- **任务导入**：AWB 模式放出任务导入，本机 Codex 会话可直接交接成能接着干的 Beatrice 会话；rollout 已被清理的会话不再列出来
- **AWB / SSH 会话的改动卡支持撤销与重新应用**，修改类文件也可撤销
- **消息旁的分叉按钮对 AWB / SSH 会话放开**；`beatrice_helper` 的 control 与 handoff 一并放开
- 辅助模型接通：起标题 / 任务摘要 / `/help` 路由 / hook 脚本 / Auto 审阅改走 Server 的 `model_oneshot`。此前这些在 AWB 下全部静默降级（起标题回退成首条消息截断、摘要不生成、Auto 审阅一直走「审阅器不可用」）
- 运行中状态栏显示生成 tok/s；用量页新增「当天」档并默认选中，当天走 24 小时柱

桥与稳定性：

- **桥断线自动续传**：跨洋链路上桥被判死时，回复出到一半就断。判死阈值 10s → 20s（跨洋拥塞时 pong 晚十几秒是常态），流断后按退避重连、用 `lastSeq` 从断点 attach，迭代器全程不结束。上游只做了 attach + sinceSeq 协议，流断一律当会话结束，这是往前做的那半
- 心跳照上游 device-link 重写，出字期间不再自己把桥判死；不再因单次丢 pong 或主进程卡顿就拆连接
- 桥断开导致的消息取消不再抛内部 `SEND/<id>/send` 串给用户
- 用量记账接上游两道防线：重连那一轮不再丢，重连活着的会话也不再把整条会话的用量重记一遍
- 改动文件卡不再因 node token 续期整轮丢失
- 把目录窗口告诉节点 CLI，修复非 1M 模型提前自动压缩；自动压缩改用引擎侧标记识别，不再把目标模式停成「用户插话」
- 远端会话补传 `allowDangerouslySkipPermissions`，修复中途切不到「完全访问」
- 会话模型已不在目录里时对账，不再「显示一个、发另一个」
- 后台命令与异步子 Agent 的启动回执不再被当成完成

SSH 项目补齐（同一批改动的 SSH 那一半）：

- SSH 项目会话不再被本机供应商门禁挡住发送；`@` 文件补上远端扫描；右栏开关与共享订阅统计补齐
- 导入目标、「移动到项目」、右键「查看文件」、侧栏段头添加项目入口都支持 SSH 项目
- `beatrice_docs` 按 `workingDir` 前缀判工作区归属，`send_to_session` 新建会话继承 `remoteHostId`——否则 AWB / SSH 项目会起成本机会话
- 定时任务的 SSH 门禁改按工作目录判：脚本 / 前置检查 / 工作副本明确拦下并说明原因，不再跑到用户本机去
- 图片附件按上游本地会话处理，拖拽的图能发出且模型看得见（此前远端一律走不到内联分支）

界面与打磨：

- 「关于」页三项名存实亡的功能修好：Claude Code 版本号改读 Server 的实测值（此前查本机二进制恒显示「尚未就绪」）；使用统计开关在产品模式下隐藏（采集条件在 AWB 登录流程里永远不成立，且埋点打的是上游项目）；崩溃与手动日志上传改投递到用户当前登录的 Beatrice Server
- 帮助助手知识库改写成 Beatrice 现状，不再指向已隐藏的功能
- 审查面板：摘要模式列出全部文件、默认折叠、文件清单虚拟滚动、可同时展开多个文件、补回批量条；撤销合成一次 RPC；预打包 highlight.js 修掉展开 diff 白屏
- 侧栏：删掉「24h 内有活动不折叠」豁免（会话列表不再随当天活跃度堆长）、不再显示空壳「未命名任务」、项目图标统一为文件夹/云、远程项目只留图标并藏掉 SSH scratch 工作区、项目顺序默认值改为手动、会话只在发送与 turn 停下时上浮
- 自动化任务的项目下拉能选 SSH 项目；脚本模式下拉隐藏 SSH 项目并恢复「对话」选项；保存校验模型改用 AWB 动态目录
- 命令卡：`/help` 补上 `/plan` 与 `/side`、`/context` 卡默认展开、插件行不再重复显示「插件」标签
- 流式逐词淡入按实测到达间隔拉长步长，修回订阅模式的一顿一顿
- 产品模式移除五个用不上的内置工具、不再显示「连接供应商」引导；浏览器开关只留在「电脑使用」页
- 钉钉 / 微信复制的图片粘进输入框显示成文件卡；文本预览的定位按钮在远端会话改为打开侧栏文件浏览器
- 独立侧栏窗口按工作区认人，同项目切会话不重建文件浏览器
- 侧栏默认值：新装默认改为优先级排序 + 文字视图（原来是按时间排序、显示按安装新旧分叉）。已经用过的客户端存过显式值，升级后看到的不变
- 子代理面板恢复多 harness：上游把它做成 Pi 专有，AWB 没有 Pi，照搬会让面板恒空。现在 Claude Code / Codex 的子代理都能看到并点进详情

**表结构变更（客户端本地库）**：

- 新增迁移 `0092_scope_messages_fts_update_trigger` / `0093_stabilize_messages_fts_rows`（上游 0095/0096 重编号）。`0093` 会 drop/rebuild 三个 FTS 触发器并新建 `messages_fts_rows` 表，**两条相对顺序不可颠倒**
- 新增迁移 `0094_parched_switch`（上游 `0093` 重编号，本仓 idx 93 已被占用）：`subagent_runs` 加 `returned_result` / `returned_result_empty` / `returned_result_truncated` / `cost_usd` 四列，纯 ALTER 加列。这四列只对 Pi durable run 写入，AWB 无 Pi，实际恒为空
- 以上升级均由 migrationRunner 自动执行，用户无需操作

**升级注意**：

- 本版把 cc-mgr 协议提到 5（bundle 0.0.25）。**客户端与服务端必须同一批上线**，旧 daemon 会拒掉新客户端的 guard，AWB 会话起不来
- 服务端本版有表结构变更，已有环境需要执行两份 ALTER 脚本（见服务端 1.0.0 节）
- Auto 审阅接通后行为会变：以前一直弹确认卡（走「审阅器不可用」降级），现在开始真裁决，会有动作被静默放行或静默拦截。这是恢复设计行为
- 侧栏默认值变了（优先级排序 + 文字视图），但**只影响全新安装**。已经用过的客户端有显式存值，升级后看到的和以前一样
- 未接入的上游提交（右侧栏拆独立窗口线、cc-mgr 协议再升一级、上下文溢出换窗、Acrylic 缩放等）依据见该批接入的 commit

## 0.3.0

### 服务端 — 2026-08-26

- 截止 commit：`e281cfa2d`
- 上一版：`e99ebe525`（0.2.0）
- 产物：`release/0.3.0/server/beatrice-release-0.3.0.tar.gz`
- SHA256：`ce8570be2e9d2dbe0a241fc9ea1f0a2c4e908e2ad8321d1b71dbfcdbdab67d7e`

相对上一版：

- 每 operator 常驻 SSH helper：远端文件、终端、项目挂载、连接池；探测降权到 operator
- 审查：git 提交/推送、切本地分支、原生 checkpoint 回滚；打开审查不再每条 git 起一座沙箱
- 浏览器 / 电脑自动化走 helper 回连桌面；暴露 transcript_list / transcript_read
- 网关与订阅模型目录按认证模式隔离；Claude 上下文只认 200k 或 1M
- 短命 bwrap 不再变成 PID 1 僵尸（节点必须 `--init` / compose `init: true`）
- SSH helper 沙箱挂 bundle、socket 与整个 cc-mgr 目录
- 网关关响应不再递归栈溢出；技能 claude-home 桥接；插件斜杠带插件名前缀
- 上传超限整批拒绝；导入排除暂存目录；Windows git 项目 CRLF 假变更清理
- cc-mgr 下行桥改块级脱敏并合并成帧；离线镜像补上 beatrice-ssh bundle
- Node 22 改为从官方 `node:22-bookworm-slim` 拷入，不再走 nodesource（失败时会静默装上没带 npm 的 Debian Node 18）
- 无表结构变更，已有环境不需要 ALTER

### 客户端 — 2026-08-26

- 截止 commit：`e281cfa2d`
- 上一版：`e99ebe525`（0.2.0）
- 产物：`release/0.3.0/client/win32-x64/`
  - `beatrice-0.3.0-Setup.exe`（首次安装）SHA256：`efb2386f84d5a672958ff40b93c172b405b05136a9f4f6d74692b4b3fc7d6d8f`
  - `beatrice-0.3.0-hotfix.zip`（热更新，管理端上传）SHA256：`ffc1f5d3059d2e98f21b4658f289993eb02a0cd2421cddc4b47380d708e9c4d9`
- 公告：`docs/release/发版公告-0.3.0.json`

相对上一版：

- SSH 目录可加成侧栏项目：浏览远端、只显示别名、hover 主机和路径、可移除
- 文件树 / 终端切到 SSH；审查可提交推送、生成提交信息、切分支、只读 Git 图谱
- Claude 会话接上原生 checkpoint 回滚
- 浏览器 / 电脑自动化在 AWB 会话可用；远端会话可在用户本机执行命令
- 图片托盘本地预览和标注，发送时再上传
- 新会话下拉可添加工作区或远程项目（加远程先选主机）
- 会话芯片显示节点共享 Claude 订阅余量
- 文件树 gitignore 置灰；后台命令输出改快照读取；发消息后会话立刻上浮
- 客户端可删除 AWB 工作区；产品模式去掉 Codex 字眼、日韩文、Android
- 安装包改名为 `beatrice-<版本>`；端点清单打包期烘焙，内网首装不再被公网 CDN 卡住
- 审查大 diff / 切分支卡顿、MCP listTools 卡住闲聊、上传超限提示等稳定性修复

## 0.2.0

### 服务端 — 2026-08-21

- 截止 commit：`e99ebe525`
- 上一版：`00fd87bc0`（0.1.0）
- 产物：`D:\beatrice-release\beatrice-release-0.2.0.tar.gz`
- SHA256：`0d0de693f0957e9431a05dc8917ea6212c97b014adfaa49db958c3a45ccf5f1b`

相对上一版：

- 订阅刷新改共享宿主凭证 + 跨进程锁，消除节点与宿主互踢
- 网关代理按已到字节转发 SSE，避免 64KB 攒包
- 文件树改用节点文件事件推送，替代逐目录高频轮询
- SSH 权限写入收口，operator SSH 文件按当前用户并集中修复
- 全局工作区配额为 0 时按不限处理
- 用量统计计入缓存读写 token
- cc-mgr 桥加心跳，避免误杀仍在听的 daemon
- Admin：用量页按全部、节点、账号下钻；HTTP 管理端一键复制账号密码修复
- 带上了 0.1.0 缺失的 `init-schema-control.sql` / `init-schema-node.sql`（`c4f1eb16f`）；无真实表结构变更，已有环境不需要 ALTER

### 客户端 — 2026-08-21

- 截止 commit：`e99ebe525`
- 上一版：`47ca9e827`（0.1.0）
- 产物：`client/apps/desktop/release/artifacts/cn/0.2.0/win32-x64/`
  - `cindy-0.2.0-Setup.exe`（首次安装）SHA256：`095fe5e5544c567490eed7c112668d722aad0fa8baee093766e15926cb6eaace`
  - `cindy-0.2.0-hotfix.zip`（热更新，管理端上传）SHA256：`551c713c75ba90096ec7f5c5afc14e854fe3b30c55ad68181ce50827f1d8297e`

相对上一版：

- 新增 beatrice_ssh：Server 上 Claude 按用户隔离的 SSH 工具，含上传/下载；SSH 主机支持编辑、改别名、密码认证、发布前测连
- 文件树显示 git 变更并支持仅看变更；git 标记观感对齐 ZCode；推送事件按目录折叠刷新
- 文件树改用节点文件事件推送，替代高频轮询
- 上传带 .git 的项目时保留 index
- 登录页可填写 Control Plane 地址
- cc-mgr 遇 4401 刷新节点票再连并加心跳
- Claude-only 启动也装配 helper MCP 桥
- 用量统计计入缓存读写 token

## 0.1.0

### 服务端 — 2026-08-20

- 截止 commit：`00fd87bc0`（工作区脏，`manifest.json` 里 `dirty: true`）
- 上一版：无（相对前一次带 MySQL 的包 `e32c32774`）
- 产物：`D:\beatrice-release\beatrice-release-0.1.0.tar.gz`
- SHA256：`2e78d70ff688e61a2fa50f6021a862ca530094fb9e688b9bd2878491d5d2c2d6`

相对上一版：

- 发布包只发 Control Plane / Execution Node 镜像和建库 SQL，不再带 MySQL
- 订阅模式在节点内刷新过期 OAuth，不用重登 Beatrice
- 建号后立即向节点投影，失败会重试
- 节点给新用户自动建 default 工作区
- 生产节点挂整目录 Claude 登录；宿主 AppArmor 的 `unpriv_bwrap` 会拦住
- 订阅会话补 `CLAUDE_CODE_ENTRYPOINT` 闸门
- 文件树监听最终仍是逐目录 `fs_list`

这一包还没有后来补的 `init-schema-*.sql`（`c4f1eb16f`）。下次服务端发版要重打才会带上。

### 客户端 — 2026-08-20

- 截止 commit：`47ca9e827`
- 上一版：无
- 产物：`client/apps/desktop/release/artifacts/cn/0.1.0/win32-x64/cindy-0.1.0-Setup.exe`
- SHA256：`8081de14a591af286265e93e53593169b1fc0803e6f0237463728082ab18526d`

相对上一版：

- 第一条走官方 `pnpm release:package` 的 Windows NSIS 安装包
- 安装身份是 Beatrice（`com.xd.beatrice`），不会覆盖 Cindy
- AWB 产品模式跳过本机 Claude / Codex / Pi 下载
- 正式包禁止加载 Vite 开发服务
- 空项目态仍能新建项目；AWB 新建对话不再被本机来源门禁挡住
