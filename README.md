# Agent Workbench

多人共享 Linux 上的 Claude Code 工作台。

| 层 | 选型 |
|---|---|
| 桌面客户端 | [Cindy](https://github.com/makecindy/cindy) fork |
| 远程 | **应用协议**（HTTP/WS + Access Token），对齐历史 agentim，**不是 SSH 主路径** |
| 引擎 | 服务器上的 Claude Code |
| 供给 | `awbctl`：Operator / Token / Personal Root |

## 文档

- 现行计划：[`docs/plan-cindy-primary.md`](docs/plan-cindy-primary.md)  
- 术语：[`docs/CONTEXT.md`](docs/CONTEXT.md)  
- [ADR-0002 Cindy 底座](docs/adr/0002-cindy-primary-base.md)  
- [ADR-0003 应用协议非 SSH](docs/adr/0003-app-protocol-not-ssh.md)

## 目标目录

```text
server/    # Workbench Server
control/   # awbctl
client/    # Cindy fork
docs/
deploy/
```

## 状态

计划已按「Cindy 桌面 + agentim 式 Server」重写。实现待开工指令。
