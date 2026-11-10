# 0043. 数字员工接聊天工具，照搬 Multica 的渠道引擎

日期：2026-11-09

## 状态

已采纳（用户 2026-11-09：先把 Multica 的 IM 适配器整个抄过来，钉钉和泛微先搭壳子，界面也要有；2026-11-10：钉钉和泛微开始接入，适配器完全照着 Multica 抄）。取代建设清单里「飞书等聊天工具集成先不介入」。

## 背景

团队想在钉钉、泛微 E10 里直接找数字员工：私聊、在群里 @、用 `/issue` 建任务。Multica 已有一套和平台无关的渠道引擎（`server/internal/integrations/channel` + `channel/engine`），飞书、Slack、钉钉、企微、Telegram 都挂在上面；`workspaces/multica` 的 `task/weaver` 分支又在它上面接通了泛微 E10（回调 + E10 二开桥接插件，桥接协议见该分支 `docs/guides/桥接协议.md`）。

## 决定

- 引擎照 Multica 的行为用 Python 重写在控制面（`awb_cp/team/channel_engine.py`），对外接口在 `awb_cp/team/channels.py`。入站流水线、`/issue` `/new` `/clear`、账号绑定、群里只认 @、群会话归连接机器人的人、调用权限只看发消息的人，都照 Multica。
- 对到 Beatrice：工作区 → 团队空间，智能体 → 数字员工，Chat → Team 对话，issue → Team 任务（`origin_type = channel`），派运行 → `runs.enqueue(kind="chat")`，`/clear` → 这一轮运行 `force_fresh_session`。
- 和 Multica 不一样的地方：
  - 控制面是单进程，不要 Multica 的跨副本连接租约和 Redis 中继。
  - 附件照 Multica 在身份、成员、调用权限都过了、真要用时才取（`InboundMessage.media_loader`），取回来直接存成对话附件，不走 Multica 的对象意图台账与对账。
  - 群消息写进对话时在正文前标上发言人（`名字：`），因为 Team 对话的消息没有发送人列。
  - 绑定页由控制面自己出（`/team/channel-bind`，用 Beatrice 账号或域账号登录），Beatrice 没有网页版；链接地址用管理端的「对外访问地址」。
  - 回复文案是中文，不按发送人语言切换：取 multica fork 泛微适配器里 Multica 自己那份中文，钉钉和泛微共用（智能体 → 数字员工、工作区 → 团队空间）。被丢掉的消息只有 `/issue` 回拒绝，普通消息不出声。
  - 凭证不加密、开关在管理端（见下一条）。
  - 适配器给的引用消息、群里最近的聊天放在 `InboundMessage.context`，写进对话时排在用户原话前面（`名字：` 前缀贴在原话上），不参与 `/new` `/clear` `/issue` 的解析；Multica 把引用块直接拼进正文。用户选中的引用标 `has_selected_context`，光发 `/clear`、`/new` 也算带了输入。
  - 平台特有的环节挂在引擎钩子上：`HOOKS`（进对话前、消息写进对话后，钉钉记群用）、适配器的可选方法 `on_ingested` / `on_settled`（钉钉表情回执，挂在投递记录上，一条消息一轮运行，不用 Multica 按批次的回执台账）、`VALIDATORS`（连接时校验凭证）。
  - 连接状态由适配器在真正连上时调 `ready()` 报告，不是一进 `connect` 就算已连接。
- 开关在管理端「平台设置 → 聊天工具渠道」，钉钉、泛微各一个（`platform_settings` 的 `team.channels`），默认全关；打开前要先填「对外访问地址」（绑定链接用它）。`GET /team/v1/channels/config` 只列打开了的平台，一个都没开时 `enabled: false`，桌面藏起「集成」页签和「消息渠道」页。关掉某个平台：不能新连，已有连接不列出、消息不处理，重新打开照旧。
- 机器人凭证（钉钉 AppSecret、泛微 Token 和回调密钥）照 GitLab 令牌、LDAP 绑定密码的口径直接存库（`secrets_json`），接口只回不保密的配置，不用 Multica 那样的 `MULTICA_<平台>_SECRET_KEY` 加密密钥（用户 2026-11-10：放在环境变量里不合适，改成管理端配置）。
- 钉钉（`awb_cp/team/channel_dingtalk.py`，照 Multica `integrations/dingtalk` 逐个文件搬，用例照它的 `*_test.go` 移植成 `server/tests/test_team_channel_dingtalk*.py`）：企业内部应用机器人的 Stream 模式，控制面拿 AppKey / AppSecret 主动连钉钉的 WebSocket 收消息（只要控制面能出网到 `api.dingtalk.com`），消息按会话排队、最多 8 路并行，连接停掉时排着的跑完再关；连接时当场换一次令牌校验凭证；文字、图片、富文本、引用（含引用卡片）照它翻译，群里按机器人在群里的名字精确去掉 @（查名字要 `qyapi_chat_manage` 权限，缺了记下原因，界面提示怎么开）；图片一条最多 4 张、每张 10 MB，只认公网地址并直连解析出的 IP；回复是 Markdown，按 15000 字节预算切分、代码块切开会补齐，群里先引用提问原话；收到消息贴「收到」表情，跑完撤掉，完成的回复发回去后贴「Done」；记下机器人所在、有人 @ 过它的群（`team_channel_group_presence`），员工详情和设置「消息渠道」里列「近期钉群」，超过 90 天没活跃的折叠，团队空间 owner / admin 能「忘记」。和 Multica 一样，机器人编码就是 AppKey。比 Multica 少的：在跑的消息处理不会超时取消（Python 线程取消不了）。
- 泛微 E10（`awb_cp/team/channel_weaver.py`，照 `task/weaver` 的 `integrations/weaver`）：E10 机器人的自定义回调直接 POST `/team/hooks/weaver/callback`，按请求头 `secret`（回调密钥）的哈希认出连接，第一条回调来时记下机器人 id 和名字；控制面够不到 E10，发消息、读引用消息和群聊记录、下载附件都经 E10 里的桥接插件（`deploy/weaver-bridge/secondev-beatrice-bridge`，由 multica 的 `MulticaBridge` 改包名、配置键 `beatrice.bridge.*` 和接口路径而来）长轮询 `/team/hooks/weaver/bridge/poll` 取指令、`/results` 回结果。插件用管理端的「泛微桥接令牌」认证，整个平台一个插件；指令放在进程内存里，控制面单进程才成立。插件离线时回复最多等它 30 分钟。比 multica 少的：回复里的附件不发回 E10，群里最近的聊天只带文字，不做翻群聊记录的工具，管理页不显示群名。
- lab 另有一个测试渠道（环境变量 `AWB_CHANNEL_TEST=1`，只在 lab 打开，不受管理端开关控制），用 HTTP 塞入站消息、读发出去的消息，验收用例靠它走完整条链路。

## 后果

- 接一个新平台只要写它的适配器（`connect` 收消息、`send` 发消息）登记进 `FACTORIES`，引擎、表、界面都不用动。
- E10 要能访问到控制面（回调和插件长轮询都是 E10 主动访问），lab 所在网段 E10 测试环境访问不到，真机联调前要先打通网络；lab 上由验收用例扮演 E10 和插件（W-1158）。
- 钉钉的真收发要一个真的企业内部应用和控制面出网，lab 不写端到端，靠 `server/tests/test_team_channel_adapters.py`。
- 桥接插件要用 E10 二开 SDK 编译，仓库里只放源码，没法在开发工作区编译验证。
