# 0043. 数字员工接聊天工具，照搬 Multica 的渠道引擎

日期：2026-11-09

## 状态

已采纳（用户 2026-11-09：先把 Multica 的 IM 适配器整个抄过来，钉钉和泛微先搭壳子，界面也要有）。取代建设清单里「飞书等聊天工具集成先不介入」。

## 背景

团队想在钉钉、泛微 E10 里直接找数字员工：私聊、在群里 @、用 `/issue` 建任务。Multica 已有一套和平台无关的渠道引擎（`server/internal/integrations/channel` + `channel/engine`），飞书、Slack、钉钉、企微、Telegram 都挂在上面；`workspaces/multica` 的 `task/weaver` 分支又在它上面接通了泛微 E10（回调 + E10 二开桥接插件，桥接协议见该分支 `docs/guides/桥接协议.md`）。

## 决定

- 引擎照 Multica 的行为用 Python 重写在控制面（`awb_cp/team/channel_engine.py`），对外接口在 `awb_cp/team/channels.py`。入站流水线、`/issue` `/new` `/clear`、账号绑定、群里只认 @、群会话归连接机器人的人、调用权限只看发消息的人，都照 Multica。
- 对到 Beatrice：工作区 → 团队空间，智能体 → 数字员工，Chat → Team 对话，issue → Team 任务（`origin_type = channel`），派运行 → `runs.enqueue(kind="chat")`，`/clear` → 这一轮运行 `force_fresh_session`。
- 和 Multica 不一样的地方：
  - 控制面是单进程，不要 Multica 的跨副本连接租约和 Redis 中继。
  - 入站附件由适配器同步取回再交给引擎，不走 Multica 的延迟下载与对账。
  - 群消息写进对话时在正文前标上发言人（`名字：`），因为 Team 对话的消息没有发送人列。
  - 绑定页由控制面自己出（`/team/channel-bind`，用 Beatrice 账号或域账号登录），Beatrice 没有网页版；链接地址用 `AWB_PUBLIC_BASE_URL`。
  - 回复文案是中文，不按发送人语言切换。
  - 凭证不加密、开关在管理端（见下一条）。
- 开关在管理端「平台设置 → 聊天工具渠道」，钉钉、泛微各一个（`platform_settings` 的 `team.channels`），默认全关；打开前要先填「对外访问地址」（绑定链接用它）。`GET /team/v1/channels/config` 只列打开了的平台，一个都没开时 `enabled: false`，桌面藏起「集成」页签和「消息渠道」页。关掉某个平台：不能新连，已有连接不列出、消息不处理，重新打开照旧。
- 机器人凭证（钉钉 AppSecret、泛微 Token 和回调密钥）照 GitLab 令牌、LDAP 绑定密码的口径直接存库（`secrets_json`），接口只回不保密的配置，不用 Multica 那样的 `MULTICA_<平台>_SECRET_KEY` 加密密钥（用户 2026-11-10：放在环境变量里不合适，改成管理端配置）。
- 钉钉、泛微目前只有连接配置（凭证加密入库、连接 / 断开 / 列表），平台收发适配器还没写，连接状态显示「尚未接通」。lab 另有一个测试渠道（环境变量 `AWB_CHANNEL_TEST=1`，只在 lab 打开，不受管理端开关控制），用 HTTP 塞入站消息、读发出去的消息，验收用例靠它走完整条链路。

## 后果

- 接一个新平台只要写它的适配器（`connect` 收消息、`send` 发消息）登记进 `FACTORIES`，引擎、表、界面都不用动。
- 泛微适配器以后照 `task/weaver` 的桥接协议写，E10 二开插件 `secondev-multica-bridge` 可以基本原样复用，只改包名和配置键。
- E10 要能访问到控制面（回调和插件长轮询都是 E10 主动访问），lab 所在网段 E10 测试环境访问不到，接泛微前要先打通网络。
