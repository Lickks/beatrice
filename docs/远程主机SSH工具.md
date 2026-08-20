# beatrice_ssh —— Server 上 Claude 的远程主机 SSH 工具

让 Beatrice Server 上的 Claude（execution node 的 operator sandbox）通过 SSH 对**你登记过的业务机**执行命令，而不是让模型手拼 `ssh`、也不是把项目搬到业务机。

## 原理一句话

Claude 仍住在 Server 工作区；它能对 `设置 → 远程连接 → SSH 远程主机` 里登记过的主机执行命令。主机与私钥存放在该账号在服务器的 `$HOME/.ssh/`（`hosts.json` + `keys/<id>`），按账号隔离。

- 桌面到 Server：仍走 Token + HTTP/WS（不变）
- Server 的 Claude 到业务机：由节点上的 `beatrice_ssh` MCP 用 ssh2 直连业务机 22 端口
- 没登记的主机连不上（`HOST_NOT_FOUND`）
- 用户 A 登记的主机/私钥，用户 B 不可见

## 用户怎么用

1. 打开 `设置 → 远程连接 → SSH 远程主机`，点「添加主机」：
   填写 别名（id）、名称、主机地址、端口、登录用户、私钥（粘贴 OPENSSH 私钥内容）。
2. 在任意会话里让 Claude：「去 web-1 上看 nginx 日志」「在 db 上重启 redis」。
3. Claude 调 `ssh_exec` 执行；会弹批准，确认后把 stdout/stderr 结果回来说给你。
4. 想改/删，回到设置面板操作。

只支持密钥认证；不支持密码、交互终端、跳板机（v1）。

## Claude 看到的工具

- `ssh_list_hosts`：列出已登记主机（免批）
- `ssh_host_status`：测连一台主机（免批）
- `ssh_exec`：在已登记主机上执行一条命令（需批准）

## 数据存放

- `/data/operators/<user>/home/.ssh/hosts.json`：`[{ id, name, host, port, user, key }]`
- `/data/operators/<user>/home/.ssh/keys/<id>`：该主机的私钥
- 私钥不出现在主机列表返回、不进 transcript / 评审 diff（`review_evidence` 已过滤 `.ssh`）

## 网络前提

Execution Node 必须能访问业务机的 22 端口。连不上、端口不通是网络/防火墙问题，不是产品缺陷。

## 实现落点

- 节点 MCP bundle：`client/packages/maker-beatrice-ssh/`（打包 `dist/beatrice-ssh.cjs` → 节点 `/opt/awb/cc-mgr/`）
- 注入：`client/apps/desktop/src/main/maker-host/awb-cc.ts`（stdio MCP）
- 审批：`client/apps/desktop/src/main/maker-host/mcp-tool-approval-policy.ts`
- Server RPC：`server/awb_server/rpc.py` + `fs.py`（`ssh_host_list/add/update/remove`）
- 隔离目录：`server/awb_server/isolation.py`（`ensure_os_tree` 补建 `.ssh`）
- 设置 UI：`client/apps/desktop/src/renderer/components/settings/AwbRemoteHostsSection.tsx`
- 文档：`docs/adr/0004-beatrice-ssh-tool.md`
