# Beatrice 客户端使用手册

## 登录

Beatrice 内置 Control Plane 地址。生产客户端在打包时通过 `AWB_CONTROL_PLANE_URL=https://<control-plane>` 注入该地址，编译进 Electron main；登录页和 renderer 不读取或展示它，用户运行时不能修改。开发启动也必须在启动命令中提供该变量，本机开发允许 `http://127.0.0.1:<port>`，生产构建只接受 HTTPS。

登录页只填写：

- 账号
- 密码

登录流程：

1. Beatrice 向 CP `POST /auth/login`。
2. CP 返回 Control session、归属节点地址和短期 Node access token。
3. Beatrice 自动连接归属节点。
4. Node access token 临近过期或节点返回 401 时，Beatrice 通过 CP 刷新一次并重试。

Control session 和 Node access token 只保存在 Electron main，不暴露给 renderer。

## 使用路径

登录后，业务流量直连归属节点：

| 功能 | 通道 |
|---|---|
| 工作区、会话、模型、技能和插件 | 节点 `/rpc` |
| 聊天与工具审批 | 节点 `/cc-mgr` WebSocket |
| 文件上传与下载 | 节点 `/fs/upload`、`/fs/download` |
| 事件流 | 节点 `/events` |
| 终端 | 节点终端 WebSocket |

更新检查和公告始终访问 CP `/client-updates/*`。

## 日常操作

1. 登录后选择或创建工作区。
2. 新建会话并发送消息。会话使用 Server catalog 提供的 Claude 模型。
3. 侧栏文件树可浏览、编辑、上传和下载节点工作区文件。
4. 工具需要确认时，在 Beatrice 审批界面允许或拒绝。
5. 切换模型会写入当前会话，并在下一次 cc-mgr spawn 或 send 时生效。
6. 切换权限时，活动会话立即同步；未启动的会话在首次发送时生效。

退出登录会吊销 Control session 并清除本地凭证，不删除节点上的工作区和历史会话。

## 节点归属

节点由管理员在 CP 手工指定。单节点分配人数不限，也不会自动负载均衡。

管理员改派节点后，Beatrice 获取新节点地址和节点票。原节点的工作区与会话不会自动迁移。

## 更新

客户端从固定 CP 检查版本。管理员在 CP 发布版本后，所有用户从同一更新源获取安装包和公告，节点不参与发版。

## 开发启动与验证

桌面目录为 `client/`，远程协议包为 `client/packages/awb-remote`。

```bash
cd client
AWB_PRODUCT_MODE=1 AWB_CONTROL_PLANE_URL=http://127.0.0.1:8788 pnpm --filter desktop run dev
```

改动 main、preload、IPC 或 AWB 相关代码后，结束 Electron、清理以下 Vite 缓存，再完整启动：

```text
client/apps/desktop/.vite
client/apps/desktop/node_modules/.vite
```

等待日志出现 `Maker initialized` 或 `registering maker:* IPC handlers` 后再验收。

相关检查：

```bash
pnpm --filter @cindy/awb-remote test
node scripts/smoke_awb_product_mode.mjs
node scripts/smoke_awb_chat_fs_contract.mjs
node scripts/smoke_awb_approval_contract.mjs
```
