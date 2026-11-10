# 0043. 数字员工接聊天工具，照搬 Multica 的渠道引擎

日期：2026-11-09

## 状态

已采纳（用户 2026-11-09：先把 Multica 的 IM 适配器整个抄过来，钉钉和泛微先搭壳子，界面也要有；2026-11-10：钉钉和泛微开始接入）。取代建设清单里「飞书等聊天工具集成先不介入」。

## 背景

团队想在钉钉、泛微 E10 里直接找数字员工：私聊、在群里 @、用 `/issue` 建任务。Multica 已有一套和平台无关的渠道引擎（`server/internal/integrations/channel` + `channel/engine`），飞书、Slack、钉钉、企微、Telegram 都挂在上面；`workspaces/multica` 的 `task/weaver` 分支又在它上面接通了泛微 E10（回调 + E10 二开桥接插件，桥接协议见该分支 `docs/guides/桥接协议.md`）。

## 决定

- 引擎照 Multica 的行为用 Python 重写在控制面（`awb_cp/team/channel_engine.py`），对外接口在 `awb_cp/team/channels.py`。入站流水线、`/issue` `/new` `/clear`、账号绑定、群里只认 @、群会话归连接机器人的人、调用权限只看发消息的人，都照 Multica。
- 对到 Beatrice：工作区 → 团队空间，智能体 → 数字员工，Chat → Team 对话，issue → Team 任务（`origin_type = channel`），派运行 → `runs.enqueue(kind="chat")`，`/clear` → 这一轮运行 `force_fresh_session`。
- 和 Multica 不一样的地方：
  - 控制面是单进程，不要 Multica 的跨副本连接租约和 Redis 中继。
  - 入站附件由适配器同步取回再交给引擎，不走 Multica 的延迟下载与对账。
  - 群消息写进对话时在正文前标上发言人（`名字：`），因为 Team 对话的消息没有发送人列。
  - 绑定页由控制面自己出（`/team/channel-bind`，用 Beatrice 账号或域账号登录），Beatrice 没有网页版；链接地址用管理端的「对外访问地址」。
  - 回复文案是中文，不按发送人语言切换。
  - 凭证不加密、开关在管理端（见下一条）。
  - 适配器给的引用消息、群里最近的聊天放在 `InboundMessage.context`，写进对话时排在用户原话前面，不参与 `/new` `/clear` `/issue` 的解析；Multica 是在适配器里先剥掉指令再拼正文。
  - 连接状态由适配器在真正连上时调 `ready()` 报告，不是一进 `connect` 就算已连接。
- 开关在管理端「平台设置 → 聊天工具渠道」，钉钉、泛微各一个（`platform_settings` 的 `team.channels`），默认全关；打开前要先填「对外访问地址」（绑定链接用它）。`GET /team/v1/channels/config` 只列打开了的平台，一个都没开时 `enabled: false`，桌面藏起「集成」页签和「消息渠道」页。关掉某个平台：不能新连，已有连接不列出、消息不处理，重新打开照旧。
- 机器人凭证（钉钉 AppSecret、泛微 Token 和回调密钥）照 GitLab 令牌、LDAP 绑定密码的口径直接存库（`secrets_json`），接口只回不保密的配置，不用 Multica 那样的 `MULTICA_<平台>_SECRET_KEY` 加密密钥（用户 2026-11-10：放在环境变量里不合适，改成管理端配置）。
- 钉钉（`awb_cp/team/channel_dingtalk.py`，照 Multica `integrations/dingtalk`）：企业内部应用机器人的 Stream 模式，控制面拿 AppKey / AppSecret 主动连钉钉的 WebSocket 收消息，用机器人发消息接口回 Markdown，群里回复先引用提问原文。只要控制面能出网到 `api.dingtalk.com`，不用钉钉回调控制面。比 Multica 少的：机器人编码直接用 AppKey，不查群里机器人的名字来剥 @，不发「思考中」表情，被引用消息里的图片不下载，每个连接一条线程按到达顺序处理消息。
- 泛微 E10（`awb_cp/team/channel_weaver.py`，照 `task/weaver` 的 `integrations/weaver`）：E10 机器人的自定义回调直接 POST `/team/hooks/weaver/callback`，按请求头 `secret`（回调密钥）的哈希认出连接，第一条回调来时记下机器人 id 和名字；控制面够不到 E10，发消息、读引用消息和群聊记录、下载附件都经 E10 里的桥接插件（`deploy/weaver-bridge/secondev-beatrice-bridge`，由 multica 的 `MulticaBridge` 改包名、配置键 `beatrice.bridge.*` 和接口路径而来）长轮询 `/team/hooks/weaver/bridge/poll` 取指令、`/results` 回结果。插件用管理端的「泛微桥接令牌」认证，整个平台一个插件；指令放在进程内存里，控制面单进程才成立。插件离线时回复最多等它 30 分钟。比 multica 少的：回复里的附件不发回 E10，群里最近的聊天只带文字，不做翻群聊记录的工具，管理页不显示群名。
- lab 另有一个测试渠道（环境变量 `AWB_CHANNEL_TEST=1`，只在 lab 打开，不受管理端开关控制），用 HTTP 塞入站消息、读发出去的消息，验收用例靠它走完整条链路。

## 后果

- 接一个新平台只要写它的适配器（`connect` 收消息、`send` 发消息）登记进 `FACTORIES`，引擎、表、界面都不用动。
- E10 要能访问到控制面（回调和插件长轮询都是 E10 主动访问），lab 所在网段 E10 测试环境访问不到，真机联调前要先打通网络；lab 上由验收用例扮演 E10 和插件（W-1158）。
- 钉钉的真收发要一个真的企业内部应用和控制面出网，lab 不写端到端，靠 `server/tests/test_team_channel_adapters.py`。
- 桥接插件要用 E10 二开 SDK 编译，仓库里只放源码，没法在开发工作区编译验证。
