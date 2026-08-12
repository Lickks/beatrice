# ADR-0003：远程模型采用应用协议（非 SSH 主路径）

- 状态：Accepted  
- 日期：2026-08-12  
- 相关：ADR-0002（Cindy 客户端底座）

## 背景

第一版 Cindy 计划默认映射上游「SSH 远程工作区」。对照 `agentim_recon` 后确认：原 agentim 是 **HTTP/WS broker + 本机 agent 进程 + 应用层鉴权**，不以 SSH 为产品入口。产品 CONTEXT 亦要求不以手工 SSH 隧道为正式入口。

## 决策

1. **正式远程路径** = Workbench Server 应用协议（RPC + fs + 事件流）+ Access Token。  
2. **Agent 与文件** 在服务器由 Runtime/FS 管理，客户端不通过 SSH 直接当执行面。  
3. **Cindy** 负责桌面 UI 与体验；其 `maker-remote-ssh` **不是** Workbench 主集成点。  
4. SSH 仅保留为 **运维** 手段（部署、排障），不进 Operator 必经产品流。

## 后果

- 必须自研/维护精简 Server（可从 agentim broker 形状裁剪）。  
- Cindy 改造重点是 **AWB Remote Provider**，不是预置 SSH Host。  
- 多人隔离主模型是 **token → personal_root**，OS 用户加固为增强项。  

## 否决

- 以 Cindy SSH remote 作为多人工作台 MVP。  
- 以系统账号登录代替 Access Token 产品流。  
