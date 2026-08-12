# ADR-0002：客户端底座采用 Cindy（整仓 fork）

- 状态：Accepted（2026-08-12 修订：远程模型见 ADR-0003）  
- 取代：ADR-0001（Codexia / CloudCLI）

## 背景

需要可改的桌面级 Agent 工作台 UI，引擎为 Claude Code。Codexia 路径在会话深度、许可与工程摩擦上不合适。Cindy（Apache-2.0）提供成熟 Electron 客户端与 Claude harness 体验。

## 决策

1. **客户端**整仓 fork Cindy（`client/`，分支 `awb/primary`）。  
2. **远程执行与多用户隔离不走 Cindy 默认 SSH remote 产品路径**；见 ADR-0003。  
3. Cindy 上增加 **AWB Remote Provider**（Server URL + Access Token + fs/session/turn）。  
4. 默认 Skip Cindy 云、弱化 Codex/IM；Engine 体验对齐 Claude。  
5. Codexia / codexia-web / CloudCLI 主路径作废。

## 后果

- 获得桌面 UI 与 Claude 交互资产，避免从零画壳。  
- 必须自研 Workbench Server（agentim 同构应用协议）。  
- Cindy 接线成本集中在 transport，而非「配 SSH 就算远程」。  
