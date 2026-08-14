# docs/

AWB 文档入口。实现以仓库代码为准；本目录只收术语、协议、runbook 与 ADR。

**命名**：用户侧桌面客户端 = **Beatrice**；开源底座 / monorepo = **Cindy**（`beatrice/`）。

## 先读

| 文档 | 何时看 |
|---|---|
| [CONTEXT.md](CONTEXT.md) | 术语与边界（含 Beatrice / Cindy） |
| [runbook-deploy-production.md](runbook-deploy-production.md) | **正式上线** |
| [runbook-server.md](runbook-server.md) | 本机/服务器跑 Server、隔离、限流 |
| [runbook-admin-web.md](runbook-admin-web.md) | 建号、连接包、Admin 日常 |
| [runbook-beatrice.md](runbook-beatrice.md) | Beatrice 客户端与产品模式 |

## 协议与隔离

| 文档 | 内容 |
|---|---|
| [protocol/rpc-methods.md](protocol/rpc-methods.md) | `POST /rpc` 方法表 |
| [protocol/events.md](protocol/events.md) | SSE / 事件 |
| [claude-isolation.md](claude-isolation.md) | Claude 用户态隔离期望 |
| [plan-operator-os-isolation.md](plan-operator-os-isolation.md) | OS 隔离落地说明 |

## 决策与历史计划

| 文档 | 内容 |
|---|---|
| [adr/0002-cindy-primary-base.md](adr/0002-cindy-primary-base.md) | 以 Cindy 为 UI 底座；产品品牌 Beatrice |
| [adr/0003-app-protocol-not-ssh.md](adr/0003-app-protocol-not-ssh.md) | 应用协议，非 SSH |
| [adr/0001-superseded-codexia-dual-track.md](adr/0001-superseded-codexia-dual-track.md) | 已废止：Codexia 双轨 |
| [plan-cindy-primary.md](plan-cindy-primary.md) | 早期主路径计划（历史；文中 Cindy 多指底座） |

## 联调 / 验收

| 文档 | 内容 |
|---|---|
| [runbook-electron-dual.md](runbook-electron-dual.md) | Electron / ABI / 双人 |
| [runbook-dual-acceptance.md](runbook-dual-acceptance.md) | GUI 点验清单 |

部署产物与 lab 说明见仓库 [`deploy/`](../deploy/README.md)。
