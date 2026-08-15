# Agent Workbench — 术语

小团队共享的远程 Agent 工作台：**桌面客户端 Beatrice**（基于开源 **Cindy** fork）通过 **应用层协议** 连接共享 Linux 上的 **Workbench Server**；Server 管理 Personal Root 与 **Claude Code** 进程。

> 远程形态对齐历史 agentim（HTTP/WS + 凭证），**不是** SSH 主路径。  
> UI 底座：开源 Cindy monorepo；**产品品牌：Beatrice**。旧 Codexia 路径废弃。

## Language

**Workbench / AWB**:  
产品总称：Beatrice Client + Server + Admin + 供给工具。  
_Avoid_: agentim 群聊总线, Cindy 官方云 SaaS, 手工 SSH 工作流

**Beatrice**:  
本产品的桌面客户端品牌与展示名（窗口标题、安装包 `productName`、`BRAND_NAME`、用户口头「客户端」）。  
_Avoid_: 对用户再叫「Cindy 客户端」；Cindy 仅指上游开源底座

**Cindy**:  
上游开源项目（[makecindy/cindy](https://github.com/makecindy/cindy)）与本仓 `beatrice/` monorepo fork 来源。工程上仍见 `@cindy/*` 包名、部分 env/区域常量。  
_Avoid_: 把 Cindy 官方云 SaaS 当本产品主路径；把包名 `@cindy/*` 当成必须改成的产品名

**Client**:  
Beatrice 桌面；展示会话、文件树、审批；持 Access Token 调 Server。产品模式下隐藏 Codex/Pi 主入口与 IM/计费等云向能力。  
_Avoid_: 以本机默认当执行面, 以 SSH 终端当正式 UI

**Workbench Server**:  
Linux 上的应用服务：鉴权、fs、session/turn、cc-mgr 托管、Claude runtime、Admin API。  
_Avoid_: 仅反向代理静态页, 仅 sshd

**Operator**:  
持 Access Token 使用工作台的人；对应服务器上一个 Personal Root，Linux 上通常再对应一个隔离 uid。

**Access Token**:  
管理员签发的访问凭证；Bearer 调用 Server。  
_Avoid_: 自助注册门户（MVP）, 以 SSH 私钥当产品身份

**Connection Pack / 连接包**:  
发给用户导入 **Beatrice** 的扁平 JSON：`server_url` + `access_token` + `operator` + `display_name`。  
产品语义：**一账号一包**；可在 Admin 重复查看；「重新生成」= 吊销旧 token 后签发新包。  
_Avoid_: 把完整信封当唯一导入格式；无故 reissue 导致全员 401

**Claim / 领取码**:  
可选的一次性 `/claim/<code>` 领取链路；日常主路径是直接发连接包 JSON，不是领取码中心。

**Access Gateway**:  
Server 内鉴权与路由：token → operator → personal_root。  
_Avoid_: 无鉴权直连, 仅靠客户端自觉

**Personal Root**:  
Operator 在服务器上的目录根（`data/operators/<name>/`）；含 `home/`、`workspaces/`、`state/`。管理员建号时预建。

**Agent Session**:  
Server 上的会话实体；绑定 Workspace 与 Claude resume 标识。桌面侧 AWB 会话 `remoteHostId === 'awb'`。

**Workspace**:  
Personal Root 下的工作目录；Claude cwd 与文件树根。

**Turn**:  
一次用户输入驱动的 Claude 执行闭环（辅助路径 / 协议层概念）。产品聊天主路径是桌面经 cc-mgr，不是客户端自己跑引擎。

**Engine**:  
Claude Code（服务器进程）。  
_Avoid_: 默认 Codex, 在客户端重写 Agent 大脑

**cc-mgr**:  
产品 Claude 路径：Server 为每个 Operator 托管 Node Claude SDK daemon（socket 在 `state/`），Beatrice `remoteCcQueryFactory` 经 WS 对话。

**Control Plane**:  
`awbctl` + **Admin Web**（`/admin/`）：建 Operator、发/吊销 Token、连接包、代建 Workspace、隔离 Doctor/修复、用量与设置。  
元数据在 **MySQL**，文件树在 Personal Root。  
_Avoid_: 把「审计子系统 / audit_events」当作现行能力（已移除）

**Isolation / 隔离**:  
应用层（token→operator 校验）+ 系统层（per-operator uid/HOME/目录 0700）+ 可选沙箱（bwrap）。  
建号在 Linux 上默认可自动 `useradd` + `ensure_os_tree`；失败 fail-closed。

**Remote Transport**:  
HTTPS/WSS 上的 RPC、fs、事件流、cc-mgr WebSocket。  
_Avoid_: 产品主路径 SSH, 依赖 Cindy 官方云后端
