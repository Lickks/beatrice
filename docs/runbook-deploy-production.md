# 正式上线部署手册（Workbench Server）

面向：**要把 AWB 部署到真实 Linux 服务器，给真实用户用 Beatrice 桌面客户端连接**。

> **先分清两件事**  
> - `deploy/docker` + `.env.lab` = **实验室 / 开发联调**，本机验证用。  
> - **正式上线** = 服务器 + **生产密钥** + **HTTPS** + **持久化/备份** + **建号发连接包** + **验收**。  
> 不是「把 lab 脚本原样跑一遍就上线」。

相关文档：

- 开发 lab：`deploy/docker/README.md`
- Server 细节：`docs/runbook-server.md`
- Admin：`docs/runbook-admin-web.md`
- 客户端：`docs/runbook-beatrice.md`
- 隔离：`docs/claude-isolation.md`

---

## 1. 你要准备什么

| 项 | 说明 |
|---|---|
| 一台 **Linux** 服务器 | x86_64；要跑隔离 / bwrap，不要用 Windows 当生产 Server |
| Docker + Compose | 推荐生产也用容器（与 lab 同构，易维护） |
| 域名（建议） | 如 `awb.example.com`；内网可用 IP，但仍建议 HTTPS |
| 模型网关 | `ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY`（Anthropic 兼容） |
| 磁盘 | 工作区文件会涨；预留足够空间，独立数据盘更好 |

---

## 2. 架构（上线后长什么样）

```text
用户 Beatrice ──HTTPS──► Nginx/Caddy ──► awb-server:8788
                                         │
                                         ├─ MySQL（账号/token/会话元数据）
                                         ├─ /data/operators/<用户>/（文件与 HOME）
                                         └─ cc-mgr + Claude Code（按用户隔离跑）
```

- 公网只暴露 **443**（或内网 HTTPS）。
- **不要**把 MySQL `3306` 暴露到公网。
- 生产 Admin Token、DB 密码、网关 Key **全部换新**，不要用 lab 默认值。

---

## 3. 推荐路径：Docker 部署（生产）

### 3.1 服务器上拉代码

```bash
# 示例
sudo mkdir -p /opt/awb && sudo chown "$USER":"$USER" /opt/awb
cd /opt/awb
git clone <你的仓库 URL> .
# 或 rsync/scp 发布包
```

### 3.2 写生产环境变量（不要用 .env.lab）

```bash
cp deploy/docker/.env.lab.example deploy/docker/.env.prod
chmod 600 deploy/docker/.env.prod
```

编辑 `deploy/docker/.env.prod`，至少改这些：

```bash
# ===== 必改 =====
AWB_ADMIN_TOKEN=请换成超长随机串
MYSQL_ROOT_PASSWORD=请换成强密码
AWB_MYSQL_PASSWORD=请换成强密码
AWB_MYSQL_USER=awb
AWB_MYSQL_DATABASE=awb

# 客户端/连接包里的公网地址（必须是用户能访问到的）
AWB_PUBLIC_BASE_URL=https://awb.example.com

# 模型网关
ANTHROPIC_BASE_URL=https://你的网关根地址
ANTHROPIC_API_KEY=sk-生产key
ANTHROPIC_MODEL=deepseek-v4-flash

# ===== 建议生产默认 =====
AWB_ENGINE=demo
AWB_CC_MGR_ENABLED=true
AWB_RATE_LIMIT_ENABLED=true
AWB_ISOLATION_ENABLED=true
AWB_ISOLATION_MODE=os_user_sandbox
AWB_ISOLATION_SANDBOX=bwrap
AWB_ISOLATION_USER_PREFIX=awb_

# 生产不要依赖 lab 种子账号；可留空或删掉
# AWB_ISOLATION_USERS=
```

说明：

- `AWB_PUBLIC_BASE_URL` 会进连接包的 `server_url`，填错用户连不上。
- 隔离默认 `os_user_sandbox`：建号会自动 useradd + 目录树；跑任务时 bwrap 沙箱。
- lab 的 alice/bob 种子仅开发用；**生产请 Admin 新建真实账号**。

### 3.3 生产 compose 注意点

现有文件：

```bash
deploy/docker/docker-compose.yml
```

生产建议：

1. **MySQL 不要映射 `3306:3306` 到宿主机公网**（可改 override 去掉 ports，或只绑 `127.0.0.1:3306`）。
2. **8788** 建议只绑本机，由 Nginx 反代：
   - `"127.0.0.1:8788:8788"`  
   而不是 `"8788:8788"` 裸奔公网。
3. 数据卷保持：
   - `awb-data` → 操作员文件  
   - `awb-mysql` → 数据库  

可自建 `deploy/docker/docker-compose.prod.override.yml`（示例）：

```yaml
services:
  mysql:
    ports: []   # 不对外暴露；若需本机维护可改为 "127.0.0.1:3306:3306"
  awb-server:
    ports:
      - "127.0.0.1:8788:8788"
    env_file:
      - .env.prod
    environment:
      AWB_PUBLIC_BASE_URL: ${AWB_PUBLIC_BASE_URL}
```

### 3.4 启动

```bash
cd /opt/awb

docker compose \
  -f deploy/docker/docker-compose.yml \
  -f deploy/docker/docker-compose.prod.override.yml \
  --env-file deploy/docker/.env.prod \
  up --build -d

docker compose -f deploy/docker/docker-compose.yml ps
curl -sS http://127.0.0.1:8788/health
```

健康检查应返回类似：`status=ok` / service 名。

---

## 4. HTTPS 反代（必做）

示例 Nginx（WebSocket 要开）：

```nginx
server {
    listen 443 ssl http2;
    server_name awb.example.com;

    # ssl_certificate     /path/fullchain.pem;
    # ssl_certificate_key /path/privkey.pem;

    client_max_body_size 120m;   # 与上传上限匹配，可按需调

    location / {
        proxy_pass http://127.0.0.1:8788;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # WebSocket（cc-mgr / 长连接）
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

证书可用 certbot / 公司证书。配完后：

```bash
curl -sS https://awb.example.com/health
```

---

## 5. 建号与发连接包

1. 浏览器打开：`https://awb.example.com/admin/`
2. 用 `AWB_ADMIN_TOKEN` 登录
3. **概览 / 账号 → 创建**
   - 默认会：Linux 用户 + 目录树 + `default` 工作区 + **一个连接包**
4. 弹层复制 **扁平** JSON 发给用户（或安全渠道下发）
5. 之后可在 **账号详情 → 连接包 → 查看连接包** 重复打开同一份（已存档）

连接包形状（客户端直接导入）：

```json
{
  "server_url": "https://awb.example.com",
  "access_token": "…",
  "operator": "zhangsan",
  "display_name": "张三"
}
```

用户：Beatrice 客户端 → 导入连接包 → 打开 AWB 工作区 → 发消息。

> **一账号一包。** 可重复查看；只有要换凭证时才点「重新生成连接包」（旧 token 立刻 401）。  
> 不要为运维方便批量 reissue。领取码 `/claim` 不是生产主路径。

---

## 6. 上线验收清单（必须做）

- [ ] `https://域名/health` 正常  
- [ ] Admin 能登录  
- [ ] 新建账号成功，有连接包；服务器上存在  
      `/data/operators/<name>/home`、`workspaces/default`  
- [ ] Beatrice 导入连接包后能发消息并收到回复  
- [ ] 让 Agent 写 `README.md`，文件在 **工作区根**  
      （`workspaces/<ws>/README.md`），不是 `$HOME/docs`  
- [ ] 两个账号互不可读对方目录（隔离）  
- [ ] 吊销 token 后旧连接 401  
- [ ] 重启容器后数据还在（卷持久化）  

可选隔离自检（容器内）：

```bash
docker exec -it awb-server bash /opt/awb/deploy/docker/verify_isolation.sh
```

---

## 7. 备份与恢复（上线第二天就会用到）

至少备份：

1. **MySQL 卷** `awb-mysql`  
2. **数据卷** `awb-data`（operators 文件）  
3. **`.env.prod`**（加密存放，勿进 git）

示例思路：

```bash
# 备份（示意：按你方备份体系改）
docker exec awb-mysql-compose mysqldump -uawb -p"$PASS" awb > awb-$(date +%F).sql
docker run --rm -v awb-data:/data -v $(pwd):/backup alpine \
  tar czf /backup/awb-data-$(date +%F).tar.gz -C /data .
```

恢复前先停服务，再还原卷/库，最后 `compose up -d`。

---

## 8. 日常运维

| 动作 | 怎么做 |
|---|---|
| 看状态 | `docker compose ps` / `curl .../health` |
| 看日志 | `docker logs -f awb-server` |
| 更新版本 | `git pull` → `compose up --build -d` |
| 新建用户 | Admin → 创建账号 → 复制连接包 |
| 再看连接包 | 账号详情 → 查看连接包（可重复） |
| 换包 / 泄露 | 账号详情 → 重新生成连接包（旧包失效） |
| 人走了 | Admin 停用账号 / 吊销 token |
| 磁盘满 | 清旧工作区、扩容数据盘 |
| 隔离自检 | 账号详情 → 隔离 → Doctor；或容器 `verify_isolation.sh` |

---

## 9. 常见坑

| 现象 | 原因 | 处理 |
|---|---|---|
| 客户端连不上 | `server_url` 填了内网 IP / http | 改成用户可达的 `https://域名` 并重签连接包 |
| 能聊不能写工作区 | 目录 root 属主 | 新版本建号/上传会 chown；旧数据需 `chown -R` 到对应用户 |
| 401 | token 吊销/错包/连错环境 | Admin 查看是否仍有效；必要时「重新生成」并让用户重导 |
| bwrap 起不来 | 镜像缺 bwrap 或 Docker 安全策略过严 | 用项目 Dockerfile；保留 compose 里 sandbox 相关 cap（懂再改） |
| Agent 文件写到奇怪目录 | 旧数据属主 root / HOME 错 | 新版本写入会 chown operator；旧树 `chown -R` 或 Doctor 修复 |
| 直接用 `.env.lab` 上线 | 弱口令 + 开发网关 | **禁止** |
| 找「审计」页 | 审计子系统已移除 | 不要部署旧 Admin 缓存；看用量/会话/进程即可 |

---

## 10. 和「lab 脚本」的关系（再强调一次）

```text
lab（本机）：
  docker compose ... --env-file .env.lab up --build -d
  → 方便开发

生产：
  服务器 + .env.prod（新密钥）+ 建议 override 收端口
  + HTTPS + 备份 + Admin 建号 + 验收
  → 才叫上线
```

compose 文件可以复用；**配置、网络暴露、密钥、验收不能复用 lab 习惯。**

---

## 11. 最小命令摘要（复制用）

```bash
# 1) 代码
cd /opt/awb && git pull   # 或首次 clone

# 2) 生产 env
cp deploy/docker/.env.lab.example deploy/docker/.env.prod
# 编辑 .env.prod（admin/DB/网关/PUBLIC_BASE_URL）

# 3) 启动（按你是否使用 override）
docker compose -f deploy/docker/docker-compose.yml \
  --env-file deploy/docker/.env.prod up --build -d

# 4) 检查
curl -sS http://127.0.0.1:8788/health

# 5) 反代 HTTPS 后
curl -sS https://awb.example.com/health

# 6) 浏览器
# https://awb.example.com/admin/  → 建账号 → 发连接包 → Beatrice 导入验收
```

---

## 12. 可选补强文件

仓库若尚未提交，可按需自建（本手册第 3～4 节已给示例正文）：

- `deploy/docker/.env.prod.example`
- `deploy/docker/docker-compose.prod.override.yml`
- `deploy/nginx/awb.conf.example`

有固定域名后，把 `AWB_PUBLIC_BASE_URL` 与 Nginx `server_name` 改成最终值即可上线。
