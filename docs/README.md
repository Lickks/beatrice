# docs/

AWB 文档入口。实现以仓库代码为准；本目录只收术语、协议、runbook 与 ADR。

**命名**：产品与仓库 = **Beatrice**；桌面代码在 `client/`；开源底座仍叫 **Cindy**。

## 先读

| 文档 | 何时看 |
|---|---|
| [术语表.md](术语表.md) | 术语与边界（含 Beatrice / Cindy） |
| [部署手册-生产上线.md](部署手册-生产上线.md) | **正式上线** |
| [运维手册-Server.md](运维手册-Server.md) | 本机/服务器跑 Server、隔离、限流 |
| [运维手册-Admin后台.md](运维手册-Admin后台.md) | 建号、重置密码、Admin 日常 |
| [使用手册-Beatrice客户端.md](使用手册-Beatrice客户端.md) | Beatrice 客户端与产品模式 |
| [Cindy上游接入手册.md](Cindy上游接入手册.md) | 接入 Cindy 新版本：流程 + 当前基线 + 四档筛选 |
| [AWB斜杠命令盘点.md](AWB斜杠命令盘点.md) | 聊天 `/` 全表：作用、AWB 能用/不能用/可改造 |

## 协议与隔离

| 文档 | 内容 |
|---|---|
| [protocol/RPC方法.md](protocol/RPC方法.md) | `POST /rpc` 方法表 |
| [protocol/事件流.md](protocol/事件流.md) | SSE / 事件 |
| [隔离说明.md](隔离说明.md) | Claude 用户态隔离期望 |

## 决策记录

| 文档 | 内容 |
|---|---|
| [adr/0002-Cindy底座主路径.md](adr/0002-Cindy底座主路径.md) | 以 Cindy 为 UI 底座；产品品牌 Beatrice |
| [adr/0003-应用协议非SSH.md](adr/0003-应用协议非SSH.md) | 应用协议，非 SSH |
| [adr/0001-superseded-codexia-dual-track.md](adr/0001-superseded-codexia-dual-track.md) | 已废止：Codexia 双轨 |

部署产物与 lab 说明见仓库 [`deploy/`](../deploy/README.md)。
