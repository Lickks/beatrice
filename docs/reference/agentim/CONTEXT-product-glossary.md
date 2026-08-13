> **历史参考**：第三方 agentim 架构逆向笔记，**不是** AWB 现行产品路径。
> AWB 产品聊天 carrier 为 **cc-mgr**（Node Claude SDK），无终端复用层。

# Agent Workbench

小团队共享的远程 Agent 工作台：多人通过 Linux 共享服务器上的本程序，各自使用独立的 Claude Code 会话进行开发。

## Language

**Workbench**:
远程共享的 Agent 工作台产品本身；提供访问控制、会话与执行入口。
_Avoid_: 总线面板, agentim 聊天台, IM

**Operator**:
持有 Access Token、使用工作台的人（开发者/运维）。
_Avoid_: 用户（泛称）, identity, 群成员

**Account**:
Operator 的身份与角色绑定；第一版以管理员签发的 Access Token 代表访问资格。
_Avoid_: Identity, 聊天账号

**Access Token**:
由管理员签发并分配给 Operator 的访问凭证；持 token 才能进入网关与自己的资源。
_Avoid_: 自助注册登录页（MVP）, 无凭证开放接入

**Access Gateway**:
服务端多用户入口：校验 Access Token，并将请求路由到该 Operator 的隔离运行时与 Personal Root。
_Avoid_: 无鉴权直连, 仅靠客户端自觉隔离

**Agent Session**:
某个 Operator 拥有的一个独立 Claude Code 工作单元；绑定一个 Workspace，可单独执行 Turn。同一 Operator 可同时拥有多个 Agent Session，并并行跑 Turn。
_Avoid_: 房间, 群聊会话, 全局唯一会话

**Workspace**:
某个 Operator 独占的服务器工作目录；该 Operator 的 Agent Session 只读写这里。
_Avoid_: 共享仓库现场, 公共 cwd, 同群可读目录

**Personal Root**:
每个 Operator 在服务器上的专属目录根；可选 Workspace 必须落在此根之下。由管理员在签发 Access Token 时预建。
_Avoid_: 任意磁盘路径, 首次连接随意选盘

**Engine**:
实际执行编码任务的运行时，固定为 Claude Code；负责工具循环、改文件、跑命令等能力。
_Avoid_: 官方 Codex Desktop 引擎, 在工作台内重写 Agent 大脑, 只换模型 API

**UI Base**:
可修改的开源工作台界面基座。主路径为 Codexia；备路径为 CloudCLI（claudecodeui）。
_Avoid_: 官方 Codex Desktop 闭源壳, agentim IM 面板, 从零自研完整 Desktop

**Primary Track (B)**:
先做的主路径：fork Codexia 作为工作台 UI（Desktop/工作站形态 + 其 headless/web 能力），默认引擎 Claude Code，外加 Access Gateway 与 Personal Root。
_Avoid_: 同时深改两条 UI 主线

**Fallback Track (A)**:
备路径：若 Primary Track 在远程多用户、可维护性或落地成本上明显不达标，再切换/加重 CloudCLI（远程 Web 形态）。
_Avoid_: 无验收标准地同时重做 A+B

**Control Plane**:
工作台控制面：Access Gateway、Operator 隔离、Personal Root、Session 编排；不负责 Agent 推理循环。
_Avoid_: 总线 IM, 群聊协作壳

**Per-Operator Runtime**:
每个 Operator 在服务端拥有独立运行时实例（或强隔离后端），工作范围锁定在该 Operator 的 Personal Root。
_Avoid_: 单进程多租户混跑无隔离, 全员共享同一工作目录

**Isolation Boundary**:
按 Operator 隔离：一人多 Session，但目录与可见性不跨人；禁止默认共享同一工作目录。
_Avoid_: 仅隔离会话不隔离目录, 群组共享工作区

**Turn**:
Operator 向 Agent Session 提交的一次任务执行；包含输入、过程事件与最终结果。
_Avoid_: 聊天消息, 群消息, 房间发言

**Primary Interaction**:
以 Turn 为主：在 Codexia 工作台提交任务并查看流式过程/结果。
_Avoid_: 以群聊驱动为主, 以远程桌面为主
**Session Creation**:
Operator 在自己的 Personal Root 下选择目录创建 Agent Session。
_Avoid_: spawn-request, 群消息孵化

**Visibility**:
Operator 默认只能看见并操作自己的 Agent Session、Workspace 与 Turn；管理员可查看全部。
_Avoid_: 同群可读, 成员互看工作区, 全员会话广场

**Engine Process Policy**:
默认每个 Turn 拉起/驱动一次 Claude Code 执行，结束后不长期占坑；Agent Session 保留可 resume 的引擎会话标识，以便同一 Session 接着聊。
_Avoid_: 无 resume 的纯无状态回合

**Engine Credentials**:
共享服务器使用机器上已登录的 Claude Code 账号/凭证；产品侧 Access Token 只隔离 Operator 工作区，不各自托管 Claude 密钥。
_Avoid_: 每 Operator 独立 Claude 密钥（MVP）

**Permission Mapping**:
Claude Code 的命令/改文件等权限请求，映射为工作台 UI 的审批流，由 Operator 确认。
_Avoid_: MVP 一律服务端静默放行, 只做只读模式

**Client Connection**:
Operator 使用 Codexia 客户端（或其后端远程入口）经 Access Token 进入 Access Gateway，再进入自己的隔离运行时；不以手工 SSH 隧道作为正式产品入口。
_Avoid_: 无鉴权直连共享运行时

**Host Platform**:
共享 Engine 与 Access Gateway 部署在 Linux 服务器上。
_Avoid_: 以 Windows 作为共享宿主首选

**Workspace Browser**:
Agent Session 内对当前 Workspace 的常驻文件树与文件预览，并允许在该 Workspace 内写文件、上传、下载。
_Avoid_: 同群共享文件树, 协作网盘, 群文件柜

**MVP Scope**:
第一版核心：Access Token 接入、Session、Turn、过程/结果、Workspace 文件树（可读可写/上传下载）。网页终端/TUI 附着非第一优先级。
_Avoid_: 群聊/房间/任务看板主功能, 会话托管卡作为主入口

**Legacy agentim Panel**:
旧的群聊/房间/任务看板/网页 IM 面板整体退役；仅可抽取鉴权、目录隔离等零件复用。
_Avoid_: 以 agentim 网页为主入口, 两套产品主 UI 长期并存
