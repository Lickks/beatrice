# Admin Web 运行手册

## 入口

- URL：`http://<host>:8788/admin/`（生产应为 `https://域名/admin/`）
- 登录：粘贴 Server `admin_token`（env `AWB_ADMIN_TOKEN` / TOML `admin_token`）
- 元数据：**MySQL 8**；文件树在 `data_dir/operators/`

## 信息架构（现行）

| 路由 | 页面 | 说明 |
|---|---|---|
| `/` | **概览** | 账号/Token/工作区/会话/24h turn 等计数 + 快捷入口 |
| `/operators` | **账号** | 列表、创建账号 |
| `/operators/:name` | **账号详情** | 子导航：密码/登录、隔离、工作区、用量、会话 |
| `/usage` | **用量** | 全局与按账号查看 token、费用、模型分布和时间趋势 |
| `/resources` | **服务器资源** | 服务器 CPU/内存/磁盘与 Claude 用户、会话、进程快照；支持按用户展开会话和工作区 |
| `/settings` | **设置** | 引擎模式、网关 URL/Key、默认模型、对外 URL、GitLab 主仓反馈、权限/cc-mgr/限流/新账号隔离默认 |

旧入口已重定向到账号：

- `/packs`、`/tokens`、`/sessions`、`/processes` → `/operators`
- **审计页已彻底移除**（后端 `audit_events` / JSONL 审计子系统同步删除）

## 本地开发

```bash
# MySQL（示例）
docker run -d --name awb-mysql \
  -e MYSQL_ROOT_PASSWORD=awbroot \
  -e MYSQL_DATABASE=awb -e MYSQL_USER=awb -e MYSQL_PASSWORD=awbpass \
  -p 3306:3306 mysql:8.0

export AWB_MYSQL_HOST=127.0.0.1
export AWB_MYSQL_USER=awb
export AWB_MYSQL_PASSWORD=awbpass
export AWB_MYSQL_DATABASE=awb

pip install -r server/requirements.txt
python -m awb_server --data-dir ./data --port 8788 --admin-token admin-dev

# Admin UI 热更新
cd admin-ui && npm install && npm run dev
# 或构建进 Server 静态目录
npm run build   # → server/awb_server/static/admin
```

Docker lab：

```bash
docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab up --build -d
# Admin: http://127.0.0.1:8788/admin/  token 见 AWB_ADMIN_TOKEN
```

## 日常操作

### 建号

1. 登录 `/admin/`
2. **账号 → 创建**
3. 默认会完成：
   - Personal Root 目录树（`home/`、`workspaces/`、`state/`）
   - Linux 上：OS 用户 + chown（隔离开启时）
   - `default` 工作区
   - **生成一次性初始密码**
4. 弹层展示初始密码（**只显示这一次**）→ 复制后安全转交用户；用户凭「服务器地址 + 账号 + 密码」在 **Beatrice** 客户端登录

### 密码管理（账号登录主路径）

产品主路径是账号密码登录，连接包已下线。密码语义：

| 动作 | 行为 |
|---|---|
| 创建账号 | 系统生成一次性初始密码（只显示一次） |
| **重置密码** | 生成新密码（只显示一次）+ **吊销该账号全部 token**；旧客户端立刻 401，需用新密码重新登录 |
| 忘记密码 | 管理员和用户都不用记得旧密码：重置一次即可，密码只存 scrypt 哈希，任何人也看不到明文 |

- 账号详情 → **密码 / 登录** 页签 → 「重置密码」。
- 重置同时吊销会话 = 忘记密码顺带当安全事件处理（可疑会话一并踢掉）。
- 管理员后台自身的凭证走部署配置（`AWB_ADMIN_TOKEN`），不在数据库里，不归用户密码管。

### 隔离

账号详情 → **隔离**：

- 查看 `isolation_mode` / unix 用户 / uid
- 绑定 OS 用户、跑 **Doctor**、修复目录权限
- 停用 / 恢复 / 归档

Linux 生产：建号默认自动 provision；Windows 开发主机隔离强制 off。建号表单可显式选 `off` / `os_user` / `os_user_sandbox`，默认值来自设置页。

### 设置（平台配置）

`/settings` 写入 MySQL `platform_settings`，覆盖 env / TOML，**不必重启容器**：

| 区块 | 可改 |
|---|---|
| 引擎 | 模式、网关 Base URL、API Key（管理端可回显）、网关默认模型；订阅默认模型跟官方 `/v1/models`（OAuth），失败才回落静态表 |
| 订阅 | 同步/清除主机 Claude 登录 |
| 平台 | `public_base_url`、默认权限模式、新账号隔离默认、cc-mgr 并发/空闲、RPC 限流 |
| GitLab | 主仓地址、项目路径、Project Access Token（Bot 代提产品反馈） |

Key 在设置页可回显、可复制。改网关或 cc-mgr 策略会停现有 daemon，下次会话按新配置拉起。

### GitLab 主仓反馈（桌面 /issue 与「问题反馈」）

产品反馈打 **业务主仓**，不是单独的反馈仓。全员共用一个项目 Bot：用户不用有 GitLab 账号。操作员身份盖在 issue 的 `awb-operator:<账号>` label 和正文头上。

配置写 MySQL `platform_settings`（`gitlab.base_url` / `gitlab.project_path` / `gitlab.token`），也可被 env `AWB_GITLAB_BASE_URL`、`AWB_GITLAB_PROJECT_PATH`、`AWB_GITLAB_TOKEN` 兜底。迁内网只改地址（必要时改路径和 token），不用改代码、不用给每人开号。

**1. 在 GitLab 建 Bot（只做一次）**

1. 打开业务主仓（路径形如 `group/repo`）
2. **Settings → Access Tokens → Add new token**
3. 名称例如 `beatrice-feedback-bot`；Role **Developer**；Scopes 勾 **`api`**
4. 创建后复制 token（只显示一次）。GitLab 会生成项目机器人用户，Beatrice **不会**再注册一个 Bot

建议主仓里已有 `bug`、`feature` 两个 label。`awb-operator:<账号>` 第一次提单时 GitLab 一般会自动建。

**2. 填进管理端**

1. `/admin/` → **设置 → 连接 → GitLab 反馈**
2. 三项：
   - **GitLab 地址**：例如现在的公网 `https://gitlab.example.com`；迁内网改成内网地址
   - **项目路径**：主仓 `group/repo`（不要 `.git`，不要完整 URL）
   - **Project Access Token**：上一步的 token
3. **保存 GitLab**。提示「已就绪」即可

清空 token 框再保存 **不会**清掉已有 token。要换 token，贴新的再保存。

**3. 验收**

- 桌面左上角 ≡ → **问题反馈**：能刷列表（没有单是空引导，不是报错）
- 对话 `/issue` → 确认提交：主仓出现一条，作者是项目 Bot，带 `awb-operator:<该账号>`
- 点开一条：页内能看正文和评论

三项没配齐时，桌面报 `GitLab feedback is not configured`。

### 人走 / 丢 token

- **停用账号**：该账号全部 token 立刻 401
- **重置密码**：生成新密码（只显示一次）并吊销该账号全部会话
- 不要无故批量吊销无关账号

## 工作目录

```text
data/operators/<name>/
  home/                 # Claude HOME
  workspaces/default/   # 默认工程根
  state/                # cc-mgr socket/log 等
```

详情页可代建更多 workspace（仅名称，路径由服务端计算）。

## API 自测

```bash
export AWB_MYSQL_HOST=127.0.0.1 AWB_MYSQL_USER=awb AWB_MYSQL_PASSWORD=awbpass AWB_MYSQL_DATABASE=awb
python scripts/smoke_admin_api.py   # SMOKE_ADMIN_API_OK
```

相关：[`运维手册-Server.md`](运维手册-Server.md)、[`部署手册-生产上线.md`](部署手册-生产上线.md)。
