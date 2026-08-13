# Agent Workbench

小团队共享的远程 Agent 工作台：**桌面客户端（Cindy fork）** 通过 **应用层协议** 连接共享 Linux 上的 **Workbench Server**；Server 管理 Personal Root 与 **Claude Code** 进程。

> 远程形态对齐历史 agentim（HTTP/WS + 凭证），**不是** SSH 主路径。  
> UI 底座：Cindy。旧 Codexia 路径废弃。

## Language

**Workbench**:  
产品总称：Client + Server + 供给工具。  
_Avoid_: agentim 群聊总线, Cindy 官方云 SaaS, 手工 SSH 工作流

**Client**:  
Cindy 桌面 fork；展示会话、文件树、审批；持 Access Token 调 Server。  
_Avoid_: 以本机默认当执行面, 以 SSH 终端当正式 UI

**Workbench Server**:  
Linux 上的应用服务（类精简 agentim broker）：鉴权、fs、session/turn、Claude runtime。  
_Avoid_: 仅反向代理静态页, 仅 sshd

**Operator**:  
持 Access Token 使用工作台的人。

**Access Token**:  
管理员签发的访问凭证；Bearer 调用 Server。  
_Avoid_: 自助注册门户（MVP）, 以 SSH 私钥当产品身份

**Access Gateway**:  
Server 内鉴权与路由：token → operator → personal_root。  
_Avoid_: 无鉴权直连, 仅靠客户端自觉

**Personal Root**:  
Operator 在服务器上的目录根；Workspace 必在其下。管理员预建。

**Agent Session**:  
Server 上的会话实体；绑定 Workspace 与 Claude resume 标识。

**Workspace**:  
Personal Root 下的工作目录。

**Turn**:  
一次用户输入驱动的 Claude 执行闭环。

**Engine**:  
Claude Code（服务器进程）。  
_Avoid_: 默认 Codex, 在客户端重写 Agent 大脑

**Control Plane**:  
`awbctl` + **Admin Web**（`/admin/`）：建 Operator、发/吊销 Token、连接包/领取码、代建 Workspace、审计；元数据在 **MySQL**，文件树在 Personal Root。

**Remote Transport**:  
HTTPS/WSS 上的 RPC、fs、事件流。  
_Avoid_: 产品主路径 SSH, 依赖 Cindy 云后端
