<p align="center">
  <img src="docs/assets/beatrice-readme-banner.png" alt="Beatrice" width="920">
</p>

<h1 align="center">Beatrice</h1>

<p align="center"><strong>面向团队的自托管 AI 工作台</strong></p>
<p align="center">一份 Claude 订阅，多人共用 · 独立账号和工作区 · 网页管理端</p>

<p align="center">
  <a href="docs/ops/部署手册-生产总览.md"><strong>Docker 部署</strong></a> ·
  <a href="https://github.com/Lickks/beatrice/releases"><strong>版本下载</strong></a> ·
  <a href="server/control-plane/docs-site/guide/quickstart.md">五分钟上手</a> ·
  <a href="LICENSE">Apache-2.0</a>
</p>

Claude Code 和 Codex 跑在你自己的 Linux 服务器上。团队成员用各自的 Beatrice 账号登录桌面端，管理员统一配置订阅、分配额度和查看用量。

![Beatrice Solo 桌面工作台（演示数据）](docs/assets/beatrice-solo-demo.png)

## 设计理念

团队共用的是执行节点上的 **Claude 订阅**。每个人独立使用的是 **Beatrice 账号和工作环境**。

- **订阅和执行都留在服务器。** 管理员在执行节点上完成 Claude 订阅授权。分到同一份订阅的成员，由同一节点上的 Claude Code 使用这份登录并向 Anthropic 发起请求。成员换一台电脑登录 Beatrice，Claude Code 仍在服务器上运行。
- **每个成员都有自己的隔离环境。** 执行节点给每个 Beatrice 账号分配独立的 Linux 用户、家目录和工作区。AI 以该用户身份在沙箱里运行，其他成员的目录不挂载到它的环境里。项目文件、会话历史和运行进程按账号隔离。
- **用一个管理端管整个团队。** 成员增减、订阅配置和用量管理都在同一个网页管理端完成。

## 系统架构

![Beatrice 团队使用架构。桌面端登录控制面后直连执行节点。节点统一管理订阅，每个成员在独立的 Linux 环境里工作。](docs/assets/beatrice-architecture.png)

一套部署由 **一个控制面和一台或多台 Linux 执行节点**组成。控制面负责登录、节点分配、团队协作和网页管理端。执行节点运行 Claude Code 与 Codex、维护共享订阅，并按成员记录用量。登录后，桌面端拿着短期凭证直连成员所属节点。

| 链路 | 协议与用途 |
| --- | --- |
| 桌面端 → 控制面 | **HTTPS** 登录；通过 **SSE** 接收 Team 实时事件。管理浏览器也通过 HTTPS 访问控制面。 |
| 控制面 ↔ 执行节点 | **HTTP(S)** 心跳、配置同步和节点管理请求。 |
| 桌面端 ↔ 执行节点 | **HTTP(S)** RPC 和文件上传下载；**WebSocket** 传输对话、交互终端和文件变更通知，启用 TLS 后使用 **WSS**。 |
| 执行节点 → 引擎 | 通过本地 **Unix Socket** 接入每个成员的引擎进程。Claude 的对话通道使用 cc-mgr 的 **NDJSON** 消息，Codex 使用 app-server 的 **JSON-RPC**。 |
| 引擎 → 工具 | 通过 **MCP** 调用工具。本地 MCP 服务可走 **stdio**，远程服务可走 **HTTP / SSE**。图中左向虚线表示服务器上的 AI 发起工具调用，由在线的 Beatrice 桌面端在成员电脑上运行命令、读写文件。 |
| 引擎 → 模型服务 | 订阅模式下，节点上的引擎通过 **HTTPS** 连接 Anthropic 或 OpenAI。 |

控制面和执行节点使用 **MySQL** 保存服务端元数据。控制面使用 **MinIO** 保存附件、头像和安装包。工作区留在执行节点的数据卷上，桌面端使用本地 **SQLite** 保存客户端数据。[部署拓扑](docs/ops/部署手册-生产总览.md#1-拓扑)

## Solo · 团队里每个人的 AI 工作台

一个研发组可以共用一份订阅。有人让 Claude Code 修接口，有人用它跑回归测试，还有人在另一个项目里整理迁移文档。三个人各自登录、各自开会话，管理员能看到每个人用了多少，也能查订阅还剩多少。

成员可以新建空白项目、上传本机文件夹，或通过 SSH 接入另一台机器上的项目。AI 读了什么文件、改了什么、跑了哪些命令，都能在会话里查看。服务器端任务发出去后可以继续跑，关闭桌面客户端后回来仍能看结果。

需要打开电脑上的网页、操作桌面软件或上传本机文件时，可以使用 Beatrice 的桌面工具。此类操作在连接的电脑上执行，需要客户端在线。[项目与工作区](server/control-plane/docs-site/solo/projects.md) · [桌面工具](server/control-plane/docs-site/solo/desktop-tools.md)

## 管理端 · 订阅和个人额度分别看

| 你要管什么 | 在管理端能做什么 |
| --- | --- |
| **成员账号** | 开通、停用成员账号，并为成员分配执行节点。 |
| **节点订阅** | 完成引擎授权，查看节点订阅余量。一个节点可以配置一份或多份订阅。 |
| **个人用量** | 按成员配置 Beatrice 额度、查看用量，了解共同额度消耗在哪些成员的任务上。 |

订阅有自己的总额度，共用这份订阅的成员一起消耗它。Beatrice 的个人额度用于限制各成员在平台上的使用量。

## Team · 每个数字员工有自己的工位

Team 的任务协作参考 [Multica](https://multica.ai/docs/zh)。团队可以把任务分给数字员工或小队，在任务里补充要求、查看进度并验收结果。

**每个数字员工以独立的 Linux 用户身份在服务器上运行，有自己的工位。** 研发员工可以在自己的工位修复问题并提交 PR，测试员工在另一个工位复测，把结果写回同一张任务卡。员工所有者和团队管理员可以打开获准访问的工位目录，查看文件或开终端。[Team 使用指南](server/control-plane/docs-site/team/overview.md)

## 三步开始

1. **管理员部署并配置订阅。** 按[部署手册](docs/ops/部署手册-生产总览.md)搭建 Beatrice Server，在管理端添加执行节点、完成订阅授权并开通成员账号。
2. **成员安装并登录。** 从管理员处获取桌面安装包、服务器地址和自己的账号。
3. **打开项目，发出第一个任务。** 在 Solo 新建项目或导入代码，选择 Claude Code 或 Codex，告诉它要做什么、怎样算完成。[五分钟上手](server/control-plane/docs-site/guide/quickstart.md)

桌面客户端基于 [Cindy](https://github.com/makecindy/cindy)。欢迎通过 [GitHub Issues](https://github.com/Lickks/beatrice/issues) 反馈问题，或 fork 后提交 Pull Request。

## 许可证

Beatrice 源代码采用 [Apache License 2.0](LICENSE)，允许商用、修改和再分发。桌面端保留 Cindy 的[许可文本](client/LICENSE)和[署名说明](client/NOTICE)。第三方组件沿用各自的许可证。
