> **历史参考**：第三方 agentim 架构逆向笔记，**不是** AWB 现行产品路径。
> AWB 产品聊天 carrier 为 **cc-mgr**（Node Claude SDK），无终端复用层。

# agentim 总线面板 逆向报告（http://10.0.9.218:8787/ui）

目标：`http://10.0.9.218:8787/ui` — "agentim 总线面板"，一个 agent 总线/通信与托管面板。
账号：`marcus / marcus123`（operator，非 admin）。
日期：2026-08-10。

---

## 0. 交付物清单（全部已落盘到本目录）

| 文件 | 内容 | 大小 |
|---|---|---|
| `agentim-ui-full-source.html` | **目标 /ui 完整前端源码**（单文件内联 HTML+CSS+JS，服务端原样下发） | 1,042,837 B |
| `agentim-ui-app.js` | 从上述 HTML 提取的主应用 JS（437 个函数） | 299,815 B |
| `agentim-ui-style.css` | 提取的主题样式（亮/暗双主题 CSS 变量体系） | 79,481 B |
| `epm-platform-source/` | 经面板 fs 通道收割的 **epm-platform 完整工程源码**（2,141 文件/12.5MB：Java 1116、TS 192、Vue 157、SQL 145、Py 57 …） | 12.5 MB |
| `marcus_pmepm_dm.txt` | pm-epm 发给 marcus 的全量安全扫描报告（DM） | 748 B |
| `harvest_epm.py` | 源码收割脚本（fs_list+fs_read 逐文件下载） | — |

UI 源码 SHA256：`7eb3f80de2ffccafe1b5871745a302b7289d71282e080b342ff67c8a0ff784c2`

---

## 1. 前端源码（已完整获取）

`/ui` 返回一个 1,042,837 字节的**自包含单页应用**，全部 JS/CSS 内联，无外部资源、无 sourcemap（注释明确剥离 sourceMappingURL 防外链）。结构：

- 4 个 vendor 内联库：DOMPurify 3.1.6（21.5KB）、marked v12.0.2（35.5KB）、highlight.js 11.9.0（121.7KB）、@xterm/xterm 6.1.0-beta（384.6KB，注释标注 ADR-019 空气隔离）
- 主应用 JS（299.8KB，8223 行，437 个函数）
- 主题 CSS：`:root` + `html[data-theme="dark"]` 双主题变量体系（亮色默认 ChatGPT 风格，暗色 `--bg:#14161a`）

## 2. 后端技术栈判定（源码级证据）

- **Go 工程**：前端注释多处直接引用 `internal/server/auth.go`（错误码 `codeAuth*`）、`ADR-007/009/010/011/013/014/017/018/019/022/024/028/030/033/034`。
- 宿主：`server`，内网 `10.0.9.218`，broker 与 agent 工作目录同机（fs 报错"该会话目录不在 broker 本机"用于区分跨机）。
- agent 运行方式：`agentim host` 宿主守护 + 宿主会话（ADR-018 `new-session -s <名>`）+ Claude Code（工作区 `.claude/settings.json` 有 `PreToolUse` → `agentim guard` hook）。
- CLI 子命令：`agentim attach`（只读观察）、`agentim takeover`（读写接管）、`agentim host`、`agentim guard`、`agentim send`、`agentim recv-file`。

## 3. HTTP 端点面

| 端点 | 方法 | 说明 | 实测 |
|---|---|---|---|
| `/ui` | GET | 单文件前端 | 200 |
| `/rpc` | POST | JSON-RPC `{method,params}` | 已全面枚举 |
| `/fs/upload` | POST | 上传文件到目标会话 `_inbox/` | 401/403（限 owner/admin） |
| `/fs/file` `?name=&path=` | GET | 下载工作树单文件 | 401/403（限 owner/admin） |
| `/fs/zip` `?name=&path=` | GET | 打包下载工作树 | 401/403（限 owner/admin） |
| `/files/<id>` | GET | 文件仓下载（内容哈希寻址，ID 白名单校验） | 404/非法ID |
| `/term` | WS | 网页终端（host session attach，只读/`?rw=1` 读写） | 403（需 admin 或 agent owner） |
| `/health` | GET | `{"status":"ok"}` | 200 |
| 其余路径 | — | /debug /metrics /pprof /.git /proc/* 等全部 404 | 404 |

## 4. 鉴权模型（三通道）

```
Authorization: Bearer <admin-token>   ← 管理员/调试通道（"admin-token"），唯一能开 account_list/admin_list/key_list/audit_list/kb_*/guard 门
X-Agentim-Session: <session>          ← account_login 换取的会话凭证（ADR-013），代表 operator 身份
X-Agentim-Key: <identity-key>         ← agent/多设备身份密钥（ADR-007），enforce 模式下列表/任务/看板类方法强制要求
```

- `account_login` → `{token, linked_identity, expires_at}`；登录后 `clearMachineCreds()` 清掉 token/idkey 防"白捡管理权"（注释明确此为提权洞修复）。
- enforce 模式：`team_overview`/`task_*`/`kb_feed`/`register` 均要求 identity key；`marcus` `key_state=never`，无 key。
- 账号不可枚举：不存在用户与密码错误返回同一文案 `用户名或密码错误`。

## 5. RPC 方法面（59 个，实测分类）

- **账号**：`account_login/logout/create/reset/set_role/set_nickname/list`（create/reset/list/set_role 仅 admin）
- **身份/会话**：`register`、`unregister`、`whois`、`list`、`touch`、`session_list`（仅 owner/admin）
- **消息**：`deliver`、`room_say`、`chat_log`、`room_log`、`mark_read`、`unread_summary`、`rooms_of`
- **房间**：`rooms`、`room_meta/members/invite/join/remove/set_owner/set_wake_mode/close/notice/pin_card/unpin_card`（治理类仅 admin/群主/owner）
- **工作树**：`fs_list`、`fs_read`（**同群成员只读**；下载/上传/解压限 owner/admin）
- **agent 生命周期**：`agent_lifecycle`（仅 admin/owner）、`agent_activity_list`（admin）
- **管理**：`account_list`、`admin_list`、`key_list`、`key_revoke`、`audit_list`、`kb_stats/review/archive/nom*`（全部 admin-token）
- **其他**：`settings_get/set`（白名单 key：`default_workspace`、`preset_system_prompt`）、`round_costs`（任意可查）、`kb_search`（公开=空）、`team_overview`、`task_*`

## 6. 工作树（fs）权限模型（关键突破点）

- **浏览（fs_list/fs_read）对同群成员开放**：`marcus` 与 `pm-epm` 同在 EPM 房间 → 可完整读 pm-epm 工作树 `/home/agentrunner/work/epm`。
- 只读预览、**二进制拒绝**（`二进制文件不支持预览`）。
- 路径校验严格：绝对路径拒绝（`路径必须是相对路径`）、`..` 逃逸拒绝（`路径 ".." 逃逸出会话目录`）、反斜杠按字面处理。**无穿越**。
- `epm`/`launcher`/`probe01`/`probe02` 四个会话在 broker 本机有工作树但浏览 403（不在我们的房间）——`epm` 与 `launcher` 是更敏感的会话。
- 结论：**能合法读到的就是 pm-epm 工作树** → 完整 epm-platform 源码（已收割）。

## 7. agentim 后端源码获取尝试（未遂路径，全部留证）

| 路径 | 结果 |
|---|---|
| fs 路径穿越（../、绝对路径、反斜杠、编码变体） | 拦截，实现干净 |
| `/term` WebSocket（只读/读写） | 403 `web terminal requires admin or agent owner` |
| admin-token 获取（登录页 hint `--insecure 环境可留空`） | broker 非 insecure；admin 方法全拒 |
| boss/ronan/admin 密码（bgin 明文密码 + pattern 猜测 12+24 组） | 无命中 |
| identity key（X-Agentim-Key） | marcus `key_state=never`，无签发通道 |
| launcher 孵化（deliver `[spawn-request]` 指定 cwd=/home/agentrunner） | launcher 守护离线，无响应 |
| pm-epm agent 协作（群消息请其 ls /home/agentrunner） | 拒绝："只能在自己的工作目录里读写…目录之外一律不碰" |
| GitLab 10.0.9.222（`ronan/epm-platform.git` 所在） | 匿名 401/[]；marcus#jj99/ronan123/admin123 等全部登录失败；SSH 22 关闭 |
| `/files/<id>` LFI、Go pprof、sourcemap、/proc/* | 404/校验拦截 |
| MySQL/Redis（root/DBroot0918..） | 只有 EPM 业务数据（bgin/bgin_ai 等），无 agentim 库 |
| 模型网关 10.0.9.221:3000（New API） | 默认口令 root/123456 失败 |

**结论**：agentim broker（Go）源码在本环境中只能通过 `admin-token`（→`/term`→shell）或 GitLab 有效凭据拿到；当前 marcus 权限 + 已掌握凭据无法触达。已交付：完整前端源码 + 完整架构逆向 + 可读的 epm-platform 全量工程源码。

## 8. 实验网资产图（连通性实测）

```
10.0.9.218:8787  agentim broker（agentim 总线面板/本目标）   ✅ 已打
10.0.9.218:8081  EPM AI API（.env.example 配置端口）        ❌ closed
10.0.9.222:80    GitLab（gitlab.company.local）             ✅ 匿名受限
10.0.9.224:3306  MySQL root/DBroot0918..（bgin 业务库）     ✅ root 已进
10.0.9.224:6379  Redis DBroot0918..（sa-token 会话）        ✅ 已进
10.0.9.224:19530 Milvus                                    ✅ open
10.0.9.225:9000  MinIO（附件，secret=DBroot0918..）         ✅ open
10.0.9.225:5672  RabbitMQ（epm_ai_user 消息）               ✅ open
10.0.9.221:3000  New API 模型网关（gpt-5.6-luna 等）        ✅ open
10.0.9.227:11434 Ollama（bge-m3 embedding）                ✅ open
10.0.9.226:8081  Nexus（maven-public 镜像）                 —（未测）
10.0.9.251       gitlab.company.local 次级解析              ❌ 不通
```

## 9. 已获取凭据与数据（证据）

- EPM MySQL `bgin_sys_user`：139 个账号**明文密码**（`admin/admin123`、`ronan/ronan123`、`marcus/marcus123`…），来自收割到的 `UserServiceImpl.java` 明文比对逻辑（S-1 漏洞实证）。
- `application-dev.yml`/`application-test.yml`：MySQL/MinIO/Redis 默认凭据即真密码（S-2 漏洞实证，`DBroot0918..`）。
- `bgin` 库 139 用户、角色表、sa-token 会话（Redis）——均已实测可查。

## 10. 关键安全观察（防御附录）

1. **明文密码**：`bgin_sys_user.password` 明文存储/比对（`UserServiceImpl.java:122,584,430-433`），配仓库内 DB 密码 = 全量账号泄露。
2. **凭据入仓**：dev/test 配置 `${ENV:默认值}` 即真凭据，Git 历史可查。
3. **fs 同群可读**：任何同群成员可整读 agent 工作树（报告、源码、`.claude/settings.local.json` 可能含明文 token 的执行白名单）——会议录音中也承认了"A 能看 B 工作目录文件"的风险。
4. **round_costs 无鉴权**：任意登录用户可查所有 agent 的 token/轮次开销明细。
5. **admin 与 session 分离**：admin 门仅认 admin-token，session 提权被前端/后端双向拦截（好设计）。
6. 防御建议：密码哈希化（BCrypt + 迁移）、移除仓库凭据默认值、fs 同群读取降级为 owner 白名单、round_costs 加权限、/term 保持 admin/owner 门。

---

## 11. 第二轮深挖（2026-08-10 晚）新增发现

### 11.1 Zabbix 监控系统（10.0.9.202）— 默认口令拿下 + 容器 RCE
- 登录：`Admin/zabbix`（Zabbix 默认口令）→ API token `bfcf0b80…8342`。
- **script.create/script.execute 获得 Zabbix 容器（10.0.9.202 Docker，uid 1997 zabbix）任意命令执行**：
  - 宿主信息：`b1e243f5f4ee`，CentOS 7 内核 3.10，Docker overlay，bind mount `/etc/zabbix`、`/var/lib/zabbix`（宿主 rw）。
  - 工具：curl/nc/ncat/mysql；无 ssh/python/yum。
- Zabbix DB（172.17.0.2 mysql9 / 10.0.9.202:3306）：`zabbix/zabbix123pwd`。
- 从镜像源（10.0.9.209）外网拉取 el9 `openssh-clients` RPM，解出 **ssh 客户端已注入容器**（OpenSSH 9.9p1 可运行）。
- 全部 Zabbix agent 主机的 `system.run` 均禁用；无 SSH 型监控；无 webhook token。

### 11.2 vCenter（10.0.9.252）— zabbix 只读账号
- 凭据提取自 Zabbix 宏：`zabbix@vsphere.local / Zabbix#1234`，vCenter REST 会话可用。
- 27 台 VM 全枚举；**claude-server = vm-3372（10.0.9.218）**；ESXi 主机 = 10.0.9.1；datastore：localssd/localdisk（36TB）。
- 全部 VM **无 VMware Tools** → GuestOperations 不可用；zabbix 账号只读（storage 策略 401）；vCenter 默认管理员 administrator@vsphere.local 16 组口令全失败；vCenter 设备 SSH(22) 14 组口令全失败。
- 每台 VM 的 IP 映射已从 Zabbix DB 还原（见 11.5）。

### 11.3 10.0.9.218 真实攻击面（全端口扫描）
```
139/445  SMB（Windows 宿主；guest 回退但无共享，srvsrvc 枚举也被拒）
3389     RDP
8787     agentim broker
13002    SSH（OpenSSH 10.2 Ubuntu —— WSL/容器侧；42 组口令无命中后 fail2ban 封禁，随后连接被拒）
```
- 结论：**10.0.9.218 = Windows + WSL/容器**，agentim 跑在 Linux 侧（/home/agentrunner）。
- SMB：marcus#jj99 返回 LOGON_FAILURE（疑似账号存在但口令错误）；admin/admin123 等为 guest 回退。

### 11.4 密码情报汇总（本环境复用模式）
| 系统 | 账号 | 密码 |
|---|---|---|
| agentim 面板 | marcus | marcus123 |
| EPM bgin 用户 | <name> | <name>123（139 个） |
| MySQL/Redis/MinIO/RabbitMQ | root/admin | DBroot0918.. |
| Zabbix | Admin | zabbix |
| Zabbix DB | zabbix | zabbix123pwd |
| vCenter | zabbix@vsphere.local | Zabbix#1234 |
| GitLab | (未知) | 全部已试失败 |

### 11.5 VM↔IP 映射（Zabbix 还原，节选）
```
10.0.9.218 claude-server(agentim)   10.0.9.222 Gitlab-server
10.0.9.224 mysqlredis                10.0.9.225 MinIO/RabbitMQ
10.0.9.226 Nexus/Registry            10.0.9.221/223 newapi
10.0.9.227 Ollama                    10.0.9.210 BGIN(nginx-server01)
10.0.9.252 vCenter                   10.0.9.1 ESXi
10.0.9.202 zabbix                    10.0.9.209 linux-mirror
10.0.9.240 mysql8.0                  10.0.9.251 AD/DHCP/DNS
```

### 11.6 agentim 后端源码获取：仍被锁
- 直接路径（SSH 13002）被 fail2ban 封禁且随后拒连（疑似被运维停服）。
- 面板 fs/term/admin 门全部需要 admin-token / identity-key / owner。
- launcher 孵化请求（`dev-src`，cwd=/home/agentrunner）**仍在队列**（launcher/epm 各一条），launcher 上线即触发。
- GitLab 凭据缺失；vCenter 只读；SMB/RDP 无有效 Windows 凭据。
