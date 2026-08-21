# Beatrice Admin Web 运维手册

## 入口与边界

- 地址：`https://<control-plane>/admin/`
- 登录：Control Plane 的 `AWB_ADMIN_TOKEN`
- 部署位置：仅 Control Plane
- 数据：CP MySQL 保存用户、节点、归属、控制会话、设置和发版元数据

Execution Node 不部署 Admin Web，也不提供账号密码登录、全局管理或客户端发版页面。

## 页面

| 页面 | 用途 |
|---|---|
| 账号 | 创建、启停、归档、重置密码和指定归属节点 |
| 用量 | 按日期范围查看平台、节点和账号用量；失败节点单独提示，不计入合计 |
| 资源 | 创建节点，查看节点及账号资源、Claude 状态和活动会话 |
| 设置 | 管理并下发所有节点共享的全局运行配置 |
| 发版 | 上传版本包、填写公告并发布 |

## 节点管理

1. 在“资源”页面创建节点，填写名称和客户端可达的 HTTPS 地址。
2. 保存创建结果中只显示一次的 Node credential。
3. 将 Node credential 和 CP 公钥配置到对应 Execution Node。
4. 节点启动后通过 `/node/register` 注册，并周期调用 `/node/heartbeat`。
5. 节点第一次收到该用户投影时会建立 Linux 身份，并自动创建名为 `default` 的对话工作区。已有账号若缺少该工作区，下一次心跳或节点重启也会补建。
6. 在节点详情把物理机 Claude 登录目录同步进节点，再到「设置 → 连接与认证」把认证模式改成节点订阅认证。
7. 确认节点在线、资源正常、认证模式为 `claude_subscription`，且订阅凭据可用。

Node credential 只用于注册和心跳。用户请求使用短期 Node access token；CP 管理节点使用短期 Node admin token。

## 全局设置

网关、默认模型、模型覆盖、权限模式、cc-mgr 回收策略、RPC 限流、上传上限、默认工作区配额和 GitLab 集成都由 Control Plane 保存。每次保存生成新的配置 revision，Execution Node 在注册或心跳时取得完整配置并回报应用状态。Admin Web 必须显示每个节点的目标 revision、已应用 revision 和失败原因。

Claude OAuth 凭据、订阅状态、节点地址、维护状态和硬件资源仍逐节点管理，不进入全局配置。节点详情的「从节点 Claude 登录同步」只读容器内 `/root/.claude`。隔离模式固定为 `os_user_sandbox`，没有其它选项或降级路径。

模型目录由 Control Plane 保存最近一次成功快照。设置页打开时直接展示快照；没有快照或快照超过 5 分钟时，后台从已应用当前运行配置的节点刷新，不阻塞其它设置。刷新失败保留上一次成功目录并显示错误，“刷新模型目录”只用于强制立即探测。订阅模式下只展示并测试当前订阅目录，不会用网关模型做连通性测试。

旧单机配置补迁使用 `scripts/migrate_legacy_global_settings.py`。工具默认 dry-run，报告中的 API Key 和 Token 只包含长度与 SHA-256 指纹；存在当前配置冲突时可选择保留当前值并恢复其它缺失项。

## 账号管理

### 创建账号

1. 进入“账号”并创建用户。
2. 手工选择归属节点。
3. 保存一次性初始密码，并安全转交用户。
4. Control Plane 立即把用户投影推到归属节点；节点离线时列表会带 `node_projection_pending`，下一次心跳仍会补建。
5. 用户打开 Beatrice，只输入账号和密码登录。

账号名同时用于节点持久化目录 `/data/operators/<username>/`，创建后不可修改；显示名称仍可修改。

节点选择规则：

- 必须由管理员手工指定。
- 不自动选择节点。
- 不限制每个节点可分配人数。
- 离线或维护节点可选择，但界面显示警告。

### 改派节点

改派会更新 assignment revision，使旧节点票失效，并立即停止原节点上该账号的运行时。改派只改变后续路由，不迁移原节点的工作区和会话。

### 密码与停用

| 动作 | 结果 |
|---|---|
| 创建账号 | 生成一次性初始密码 |
| 重置密码 | 生成新密码并吊销该用户全部 Control session |
| 停用账号 | 禁止新登录和节点票刷新 |
| 恢复账号 | 恢复登录，仍使用管理员指定的归属节点 |

密码仅保存强哈希。管理员无法查看既有明文密码。

## 发版

在“发版”页面：

1. 上传 Beatrice 版本 ZIP。
2. 填写版本号和中英文公告。
3. 发布并确认当前版本。
4. 从 CP `/client-updates/*` 验证清单和安装包可下载。

客户端从当前登录的 CP 检查更新。版本只发布一次，不向各节点重复上传。

## 日常检查

- CP `/health` 返回 `role=control-plane`。
- 节点心跳、资源、Claude 状态和活动会话可见。
- 新用户已明确绑定节点。
- Beatrice 输入服务器地址、账号和密码即可登录并直连归属节点。
- 节点 `/admin/`、`/auth/login` 和 `/client-updates/*` 返回 404。
- 发布后的版本可从 CP 下载。

## 构建与重启

Admin UI 源码位于 `admin-ui/`，构建产物写入 CP 静态目录：

```bash
cd admin-ui
npm install
npm run build
```

构建后重启 Control Plane Server，再强制刷新 Admin Web，确认静态资源 hash 已更新。

相关文档：[`多节点统一管理架构.md`](多节点统一管理架构.md)、[`运维手册-Server.md`](运维手册-Server.md)、[`部署手册-生产上线.md`](部署手册-生产上线.md)。
