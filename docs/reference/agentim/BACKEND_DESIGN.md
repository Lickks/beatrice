> **历史参考**：第三方 agentim 架构逆向笔记，**不是** AWB 现行产品路径。
> AWB 产品聊天 carrier 为 **cc-mgr**（Node Claude SDK），无终端复用层。

# agentim broker 后端实现推断与自研设计

> 依据：完整前端源码（`agentim-ui-app.js`，定义了全部 API 契约）+ 对 10.0.9.218:8787 的实测行为（错误码、数据结构、权限模型）。
> 目标：不拿原码，按功能契约自研一版可运行的 broker。

## 1. 总体架构（推断）

```
agentim broker（Go 单二进制，前端注释指向 internal/server/auth.go、launcherd_config.go）
│
├── HTTP/WS 服务（:8787）
│   ├── GET  /ui        内嵌单文件前端（1MB HTML，全部 JS/CSS 内联）
│   ├── POST /rpc       JSON-RPC 统一入口：{method, params} → {result}
│   ├── POST /fs/upload 上传文件到目标会话 _inbox/
│   ├── GET  /fs/file   （owner/admin）下载工作树单文件
│   ├── GET  /fs/zip    （owner/admin）打包下载工作树
│   ├── GET  /files/<id> 文件仓下载（内容哈希寻址，ID 白名单）
│   ├── WS   /term      网页终端：host session attach（只读 / ?rw=1 读写）
│   └── GET  /health    {"status":"ok"}
│
├── internal/store    状态持久化（账号/会话/身份/密钥/房间/消息/看板/任务/审计）
├── internal/launcher  launcher 守护：接收 [spawn-request] 孵化 agent
└── 宿主侧             agentim host CLI：host session new -s <名> + claude（Claude Code）
```

## 2. 数据模型（从前端字段反推）

```go
type Account struct {            // 账号（account_* 系列）
    Username     string
    PasswordHash string          // 注意：原实现错误码区分了“admin-token 管理账号”，密码侧未知
    Nickname     string
    Role         string          // operator / admin
    LinkedIdentity string        // 关联身份（ADR-013）
}

type Identity struct {           // 总线身份（register/whois）
    Name     string
    Kind     string              // operator / agent / launcher
    Owner    string              // agent 的 owner（admin_set_owner）
    KeyState string              // never / issued（X-Agentim-Key，ADR-007）
    Online   bool
    Watching bool                // 轮询心跳 TTL（pm-epm 曾 15s）
}

type Session struct {            // 会话（list 返回 + fs 作用域）
    Name        string
    Kind        string
    Owner       string
    Cwd         string           // 工作目录=fs 浏览根（“会话目录不在 broker 本机”=跨机）
    CarrierMode string           // rounds / persistent / acp-bridge
    SessionID   string           // persistent 续接 UUID
    Activity    string           // “已完成…” 活动摘要
    Online      bool
}

type Room struct {               // 群（rooms/room_*）
    Name     string
    Owner    string              // 建群者/群主（room_set_owner）
    Members  map[string]Member   // {name: {joined_at, cursor}}
    Messages []RoomMsg           // {seq, sender, text, kind, ts, reply_to_seq, file_id}
    Notice   string
    WakeMode string
}

type P2PMsg struct {             // deliver/chat_log
    ID      string              // 雪花/时间戳 ID（1786359211028561741 形态）
    From, To string
    TS       string
    Type     string              // message
    Text     string
    ReplyTo  string
    FileID   string
}

type IdentityKey struct {        // key_issue/key_list/key_revoke
    Name     string
    Key      string              // 随机高熵；host_save=true 托管在本机不回显明文
}

type KBCard struct {             // kb_*（admin 管理，approved 公开）
    ID, Owner, Status, Content ...
}

type Task struct {               // task_*（需 identity key）
    ...
}

type Settings struct {           // settings_get/set 白名单
    DefaultWorkspace string
    PresetSystemPrompt string
}

type AuditEntry struct { ... }   // audit_list（admin-token）
```

## 3. 鉴权三通道（实测确认）

| 通道 | 头 | 验证 | 能力 |
|---|---|---|---|
| 管理员 | `Authorization: Bearer <admin-token>` | 与 broker 启动配置比对（`--admin-token`/env） | account_*/admin_*/key_*/audit_*/kb 管理/guard/下载/解压 |
| 会话 | `X-Agentim-Session: <token>` | account_login 签发，映射 linked_identity，带过期 | 普通操作员面（消息/房间/同群 fs 只读） |
| 身份密钥 | `X-Agentim-Key: <key>` | key_issue 签发，enforce 模式下 team_overview/task_*/kb_feed/register/upload 强制 | agent/多设备 + 注册新会话 |

关键安全设计（实测）：
- 账号登录成功后**清空残留 admin-token/idkey**（前端注释：“堵住残留 admin-token 顶掉会话身份的提权路径”）。
- enforce 模式：`身份未签发 key(enforce)` / `auth_identity_key`。
- 账号不可枚举：不存在用户与密码错误同一文案 `用户名或密码错误`。

## 4. RPC 路由（59+2 方法，全量枚举）

```go
func (s *Server) rpc(ctx, method string, params map[string]any) (any, error) {
    switch method {
    // 账号（admin-token）
    case "account_login":   ...   // 无鉴权（登录本身）
    case "account_logout":  ...
    case "account_list", "account_create", "account_reset",
         "account_set_role", "account_set_nickname":  requireAdmin()
    // 身份/会话
    case "register", "unregister", "whois", "list", "touch": ...
    case "session_list": requireOwnerOrAdmin(agent)
    // 消息/房间
    case "deliver", "room_say", "chat_log", "room_log", "mark_read",
         "unread_summary", "rooms_of", "rooms", "room_meta",
         "room_members", "room_invite", "room_join", "room_remove",
         "room_set_owner", "room_set_wake_mode", "room_close",
         "room_notice", "room_pin_card", "room_unpin_card": ...
    // 工作树
    case "fs_list", "fs_read": requireRoomMemberOrOwnerOrAdmin(target)
    // agent 生命周期
    case "agent_lifecycle": requireOwnerOrAdmin(agent)   // wake/enable/disable/retire/rotate
    case "agent_activity_list": requireAdmin()
    // 管理（admin-token）
    case "admin_list", "admin_set_owner", "key_list", "key_issue",
         "key_revoke", "audit_list", "kb_stats", "kb_review",
         "kb_archive", "kb_noms", "kb_nom_resolve": requireAdmin()
    // 其他
    case "kb_search":       // 公开（approved）
    case "kb_get", "kb_feed", "kb_feed_room": requireKey()
    case "task_create","task_get","task_list","task_update","task_blocked": requireKey()
    case "team_overview", "round_costs", "settings_get", "settings_set": ...
    default: 400 "unknown method <m>"
    }
}
```

## 5. fs 安全模型

### 5.1 原版实测（对照）

- 会话必须有 cwd 且**在 broker 本机**（否则 `会话 X 未登记工作目录`）。
- 路径**必须相对**；`..` 逃逸拦截；反斜杠按字面。
- 原版：浏览对**同群成员**开放；下载/上传/解压限 owner/admin。
- **二进制拒绝**。

### 5.2 自研增强：OperatorWorkspace 多用户隔离（已落地）

原版「同群可读整树」在多用户共 agent 时不安全。自研改为：

```
agent (逻辑)
  └── base_repo / cwd          # 基线仓（git）
        └── .agentim/worktrees/<operator>/<session_key>   # 物理隔离
              └── branch user/<operator>/<session_key>
```

| 角色 | fs 根 | term |
|---|---|---|
| admin / agent owner | base | base 或任意 workspace |
| operator | 自己的 active worktree | 自己的 worktree |
| 同群路人 | **拒绝**（不再默认可读） | 拒绝 |

RPC：`workspace_open|list|get|status|commit|merge|abandon|delete|gc`  
回合：agentworker 按消息 `from` 选 worktree cwd，per-cwd 锁，跨用户可并行，回合后 auto-commit。

## 6. /term 与 agent 托管

- agent 由 launcher 孵化：`deliver` 一条 `[spawn-request]`（名字/任务/目录/加群/model/模式/owner 字段）给 launcher，launcher 在宿主起 宿主会话：`host session new -s <名>` + `claude`。
- `/term` WS：`host session attach -t <名>`（只读/读写由 `rw=1` 区分；只读端 disableStdin）。门禁：admin 或该 agent 的 owner。
- 生命周期：`agent_lifecycle {agent, action}` → launcherd 代为执行（rotate/退休/停用/唤醒）。
- 跨机：broker 只 attach 本机宿主会话（`该会话目录不在 broker 本机` 同源逻辑）。

## 7. 错误码约定（实测）

```json
{"error":"仅管理员(admin-token)可管理操作者账号","code":"auth_token_invalid"}
{"error":"enforce 模式必须声明身份并携带 identity key","code":"auth_identity_required"}
{"error":"身份未签发 key(enforce)","code":"auth_identity_key"}
{"error":"web terminal requires admin or agent owner"}
{"error":"unknown method X"}
```

## 8. 自研实现（本仓库）

见 `broker/`：Python FastAPI 复刻上述契约，**MySQL 唯一持久化**，支持：
- 三通道鉴权 + 账号体系
- 61 RPC 方法全量（含 `key_reset`）
- 房间/私信/已读/未读
- fs 安全模型（穿越拦截/二进制拒绝/同群只读）
- /files 内容哈希文件仓 + /fs/upload
- /term WebSocket（本机 PTY，Linux 下 host session attach 适配）
- launcher 孵化（codex/session-shell）
- 内嵌真实 /ui 前端，直接可用
