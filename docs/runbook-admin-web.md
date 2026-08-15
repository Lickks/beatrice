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
| `/operators/:name` | **账号详情** | 左侧子导航：概要 / **连接包** / 隔离 / 工作区 / 用量 等 |
| `/settings` | **设置** | 引擎模式、网关 URL/Key、默认模型、对外 URL、权限/cc-mgr/限流/新账号隔离默认 |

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
   - **签发一个连接包**
4. 弹层展示 **扁平** `client_profile` JSON → 复制 / 下载发给用户（导入 **Beatrice** 客户端）

### 连接包（一账号一包）

产品语义：

| 动作 | 行为 |
|---|---|
| 创建账号 | 自动签发 1 个连接包 |
| **查看连接包** | 可重复打开，复制同一份扁平 JSON（token 已存档） |
| **重新生成连接包** | 吊销该账号旧 token → 签发新包；**旧客户端立刻 401** |

不要「随手再签一个」；换包前先确认用户侧会重新导入。

连接包字段（客户端直接导入）：

```json
{
  "server_url": "https://awb.example.com",
  "access_token": "awb_...",
  "operator": "alice",
  "display_name": "Alice"
}
```

- `server_url` 必须是用户可达地址（生产用 HTTPS 域名；不要把内网 lab 地址发给外网用户）。
- 升级前签发的旧 token 可能没有存档 profile：点一次「重新生成」后即可重复查看。

领取码 `/claim/<code>` 仍保留在 API 层，**不是** Admin 主路径；日常发扁平 JSON 即可。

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
| 引擎 | 模式、网关 Base URL、API Key（只写）、网关默认模型；订阅默认模型跟官方 `/v1/models`（OAuth），失败才回落静态表 |
| 订阅 | 同步/清除主机 Claude 登录 |
| 平台 | `public_base_url`、默认权限模式、新账号隔离默认、cc-mgr 并发/空闲、RPC 限流 |

Key 不回显，只显示 fingerprint。改网关或 cc-mgr 策略会停现有 daemon，下次会话按新配置拉起。

### 人走 / 丢 token

- **停用账号**：该账号全部 token 立刻 401
- **吊销 / 重新生成连接包**：旧包失效，发新包
- 不要批量 reissue 无关账号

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

相关：[`runbook-server.md`](runbook-server.md)、[`runbook-deploy-production.md`](runbook-deploy-production.md)。
