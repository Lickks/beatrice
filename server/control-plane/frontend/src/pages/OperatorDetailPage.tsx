import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  assignOperatorNode, cleanupOperatorNodeData, createOperatorNodeWorkspace, deleteOperator,
  doctorOperatorNode, getOperator, getOperatorMigrationStatus, getOperatorNodeDetail, getOperatorNodeUsage,
  listNodes, planOperatorMigration, provisionOperatorNode, resetOperatorPassword, rpc,
  setOperatorNodeWorkspaceQuota, setOperatorNodeTokenQuota, listOperatorNodeSessions, startOperatorMigration,
  stopNodeSession, stopOperatorNodeRuntime, cleanupMigratedSource,
  listModelGroups, setOperatorModelGroup, type AdminData, type ControlPlaneNode,
  type ControlPlaneOperator, type MigrationPlan, type ModelGroup, type OperatorMigration,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import Modal from "../components/Modal";
import NodeSelect, { nodeStatus } from "../components/NodeSelect";
import PasswordModal from "../components/PasswordModal";
import { IconBack, IconRefresh } from "../icons";

type Tab = "account" | "usage" | "workspace" | "node";
const TABS: Array<{ id: Tab; label: string }> = [
  { id: "account", label: "账号" }, { id: "usage", label: "用量与额度" },
  { id: "workspace", label: "会话与工作区" }, { id: "node", label: "归属节点" },
];
type Confirm = "reset" | "suspend" | "archive" | "delete" | "cleanup" | null;
function obj(value: unknown): AdminData { return value && typeof value === "object" && !Array.isArray(value) ? value as AdminData : {}; }
function pick(root: AdminData, ...paths: string[]): any { for (const path of paths) { let value: any = root; for (const part of path.split(".")) value = obj(value)[part]; if (value !== undefined && value !== null) return value; } return undefined; }
function rows(root: AdminData, ...paths: string[]): AdminData[] { for (const path of paths) { const value = pick(root, path); if (Array.isArray(value)) return value.map(obj); } return []; }
function bytes(value: unknown): string { const n = Number(value); if (!Number.isFinite(n)) return "不可用"; const units = ["B", "KB", "MB", "GB", "TB"]; let size = Math.max(0, n), i = 0; while (size >= 1024 && i < 4) { size /= 1024; i += 1; } return `${size.toFixed(i > 1 && size < 10 ? 1 : 0)} ${units[i]}`; }
function time(value: unknown): string { if (!value) return "-"; const d = new Date(String(value)); return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString("zh-CN", { hour12: false }); }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function tokens(value: unknown): string { const n = Number(value || 0); if (n >= 100000000) return `${(n / 100000000).toFixed(2)}亿`; if (n >= 10000) return `${(n / 10000).toFixed(2)}万`; return String(n); }
function controlError(error: unknown, userId: string): string { const text = message(error); return /user not found/i.test(text) ? `未找到账号（user_id: ${userId}）。详情页始终按 user_id 查询，请确认列表与后端账号契约一致。` : `账号信息加载失败：${text}`; }
function lifecycleOf(operator: ControlPlaneOperator): string { return String((operator as AdminData).lifecycle || (operator.active ? "active" : "suspended")); }
function metric(root: AdminData, ...paths: string[]): string { const value = pick(root, ...paths); return value === undefined || value === null ? "-" : String(value); }
const SESSION_PAGE_SIZE = 50;
// 会话行记的 engine：cc-mgr 是 Claude 的历史引擎名（现在统一叫 claude），旧版用量记账行
// 记为 oneshot。映射到管理员认得的引擎名，原始值留在 title 里备查。
const ENGINE_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", "cc-mgr": "Claude", oneshot: "记账" };
function engineLabel(engine: unknown): string { const key = String(engine || "").toLowerCase(); return ENGINE_LABELS[key] || (key || "未知"); }

export default function OperatorDetailPage() {
  const { name: userId = "" } = useParams(); const { token } = useAuth(); const navigate = useNavigate();
  const [tab, setTab] = useState<Tab>("account"); const [operator, setOperator] = useState<ControlPlaneOperator | null>(null); const [nodes, setNodes] = useState<ControlPlaneNode[]>([]); const [detail, setDetail] = useState<AdminData>({}); const [sessionData, setSessionData] = useState<AdminData>({}); const [nodeError, setNodeError] = useState("");
  const [homeNodeId, setHomeNodeId] = useState(""); const [error, setError] = useState(""); const [notice, setNotice] = useState(""); const [busy, setBusy] = useState(false); const [confirm, setConfirm] = useState<Confirm>(null); const [password, setPassword] = useState("");
  const [workspaceOpen, setWorkspaceOpen] = useState(false); const [workspaceName, setWorkspaceName] = useState(""); const [quotaMode, setQuotaMode] = useState<"global" | "custom" | "unlimited">("global"); const [quotaMb, setQuotaMb] = useState(""); const [tokenQuotaMode, setTokenQuotaMode] = useState<"global" | "custom" | "unlimited">("global"); const [tokenQuotaM, setTokenQuotaM] = useState("");
  const [groups, setGroups] = useState<ModelGroup[]>([]);
  const [usageDays, setUsageDays] = useState(30); const [usage, setUsage] = useState<AdminData>({}); const [usageError, setUsageError] = useState(""); const [cleanupScopes, setCleanupScopes] = useState<string[]>([]);
  const [sessionOffset, setSessionOffset] = useState(0); const [showAllSessions, setShowAllSessions] = useState(false);
  const [migration, setMigration] = useState<OperatorMigration | null>(null); const [migrationPlan, setMigrationPlan] = useState<MigrationPlan | null>(null); const [migrationBusy, setMigrationBusy] = useState(false); const [showLegacyAssign, setShowLegacyAssign] = useState(false);
  const applyDetail = useCallback((value: AdminData) => { setDetail(value); const quota = pick(value, "workspace_quota_bytes", "workspace.quota_bytes"); if (quota === 0) setQuotaMode("unlimited"); else if (Number(quota) > 0) { setQuotaMode("custom"); setQuotaMb(String(Math.round(Number(quota) / 1048576))); } else setQuotaMode("global"); const tq = pick(value, "token_quota_5h", "token_quota.quota_5h"); if (tq === 0) setTokenQuotaMode("unlimited"); else if (Number(tq) > 0) { setTokenQuotaMode("custom"); setTokenQuotaM(String(Number(tq) / 1e6)); } else setTokenQuotaMode("global"); }, []);
  const loadControl = useCallback(async () => { if (!token || !userId) return; try { const [op, nodeRows] = await Promise.all([getOperator(token, userId), listNodes(token)]); setOperator(op); setNodes(nodeRows); setHomeNodeId(op.home_node_id || ""); } catch (e) { throw new Error(controlError(e, userId)); } }, [token, userId]);
  // 会话分页游标放 ref：loadNode 的默认参数从它取，这样翻页不会改变 loadNode 的引用、
  // 也就不会连带触发下面依赖 refresh 的那条 effect 再拉一次。
  const sessionPageRef = useRef({ offset: 0, all: false });
  const loadNode = useCallback(async (refresh = false, offset = sessionPageRef.current.offset, all = sessionPageRef.current.all) => { if (!token || !userId) return; try { const [nodeDetail, nodeSessions] = await Promise.all([getOperatorNodeDetail(token, userId, refresh), listOperatorNodeSessions(token, userId, { limit: SESSION_PAGE_SIZE, offset, includePlaceholders: all })]); applyDetail(nodeDetail); setSessionData(nodeSessions); setNodeError(""); } catch (e) { setNodeError(`归属节点数据不可用：${message(e)}`); } }, [token, userId, applyDetail]);
  const gotoSessionPage = (offset: number) => { sessionPageRef.current.offset = offset; setSessionOffset(offset); void loadNode(true, offset); };
  const toggleSessionScope = (all: boolean) => { sessionPageRef.current = { offset: 0, all }; setShowAllSessions(all); setSessionOffset(0); void loadNode(true, 0, all); };
  const loadUsage = useCallback(async () => { if (!token || !userId) return; try { setUsage(await getOperatorNodeUsage(token, userId, usageDays)); setUsageError(""); } catch (e) { setUsageError(`单账号用量不可用：${message(e)}`); } }, [token, userId, usageDays]);
  const refreshMigration = useCallback(async () => { if (!token || !userId) return; try { const result = await getOperatorMigrationStatus(token, { userId }); setMigration(result.migration || null); } catch { /* 没有历史作业时按无处理，不打断页面 */ } }, [token, userId]);
  const refresh = useCallback(async () => { setError(""); await Promise.all([loadControl().catch((e) => setError(message(e))), loadNode(true)]); }, [loadControl, loadNode]);
  useEffect(() => { void refresh(); }, [refresh]); useEffect(() => { if (tab === "usage") void loadUsage(); }, [tab, loadUsage]); useEffect(() => { if (tab === "node") void refreshMigration(); }, [tab, refreshMigration]);
  useEffect(() => {
    if (tab !== "node" || migration?.state !== "running") return;
    const timer = window.setInterval(() => { void refreshMigration(); }, 2000);
    return () => window.clearInterval(timer);
  }, [tab, migration?.state, refreshMigration]);
  useEffect(() => { if (tab !== "account" || !token) return; void listModelGroups(token).then((result) => setGroups(result.groups || [])).catch((e) => setError(message(e))); }, [tab, token]);
  const action = async (fn: () => Promise<any>, ok: string, reload: "control" | "node" | "usage" = "node") => { setBusy(true); setError(""); setNotice(""); try { await fn(); setNotice(ok); if (reload === "control") await loadControl(); else if (reload === "usage") await loadUsage(); else await loadNode(true); } catch (e) { setError(message(e)); } finally { setBusy(false); } };
  if (!operator) return <p className={error ? "err" : "muted"}>{error || "加载中…"}</p>;
  const assignedNode = nodes.find((node) => node.id === operator.home_node_id); const workspaces = rows(detail, "workspaces", "workspace.items"); const sessions = rows(sessionData, "sessions"); const sessionTotal = Number(pick(sessionData, "total")) || sessions.length; const doctor = obj(pick(detail, "doctor")); const totals = obj(pick(usage, "totals")); const daily = rows(usage, "daily"); const recentTurns = rows(usage, "recent_turns"); const lifecycle = lifecycleOf(operator); const controlSessions = metric(operator as AdminData, "control_sessions", "control_session_count", "login.control_sessions"); const lastLogin = metric(operator as AdminData, "last_login_at", "login.last_login_at"); const lastControlSession = metric(operator as AdminData, "last_session_at", "login.last_session_at", "last_control_session_at"); const maxDailyTokens = Math.max(1, ...daily.map((item) => Number(item.total_tokens || 0)));
  // 顶部状态条：把「这账号现在怎么了」要用的几项拼在一行，进页面零点击就能看到。
  // 只有异常才染色（warn/danger），正常保持中性，免得一屏绿字反而看不出问题。
  const toneClass = (tone: string) => tone === "warn" || tone === "danger" ? ` ${tone}` : "";
  const nodeName = operator.home_node_name || assignedNode?.name || (operator.home_node_id ? operator.home_node_id : "未分配节点");
  const nodeState = assignedNode ? nodeStatus(assignedNode) : { label: operator.home_node_id ? "状态未知" : "未分配", tone: operator.home_node_id ? "danger" : "neutral" };
  // 活跃会话数取心跳快照（session_count，两引擎求和），不是数当前页——分页后那只能是页内条数。
  const runningSessions = metric(operator as AdminData, "session_count", "sessions");
  const tokenQuotaLimit = Number(pick(detail, "token_quota_limit") || 0); const tokenQuotaUsed = Number(pick(detail, "token_quota_used") || 0);
  const tokenQuotaPercent = tokenQuotaLimit > 0 ? Math.round(tokenQuotaUsed / tokenQuotaLimit * 100) : null;
  const quotaTone = tokenQuotaPercent === null ? "" : tokenQuotaPercent >= 100 ? "danger" : tokenQuotaPercent >= 80 ? "warn" : "";
  const workspaceUsed = Number(pick(detail, "workspace_usage_bytes") || 0); const workspaceLimit = Number(pick(detail, "workspace_quota_limit") || 0);
  const workspaceTone = workspaceLimit > 0 && workspaceUsed / workspaceLimit >= 1 ? "danger" : workspaceLimit > 0 && workspaceUsed / workspaceLimit >= 0.8 ? "warn" : "";
  // 模型分组：下拉框列表 + 当前分组，账号 tab 直接用。
  const currentGroupId = String((operator as AdminData).model_group_id || ""); const currentGroup = groups.find((group) => group.id === currentGroupId);
  const groupCount = (group: ModelGroup, engine: "claude" | "codex") => (group.model_ids?.[engine] || []).length;
  const groupEmpty = (group: ModelGroup) => !groupCount(group, "claude") && !groupCount(group, "codex");
  const currentTarget = homeNodeId; const plan = migrationPlan; const blockers = migrationPlan?.blockers || [];
  const setLifecycle = (target: "suspended" | "archived" | "active") => action(
    () => rpc(token!, target === "suspended" ? "admin_operator_suspend" : target === "archived" ? "admin_operator_archive" : "admin_operator_resume", { user_id: operator.id }),
    target === "suspended" ? "账号已停用" : target === "archived" ? "账号已归档，磁盘数据已保留。" : "账号已恢复启用",
    "control",
  );
  const toggleScope = (scope: string) => setCleanupScopes((current) => current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope]);
  // 迁移面板：预检 → 启动 → 轮询。panel 里的按钮和进度都读这几个。
  const runMigrationPlan = async (targetNodeId: string) => {
    if (!token) return; setMigrationBusy(true); setError("");
    try { setMigrationPlan(await planOperatorMigration(token, operator.id, targetNodeId)); }
    catch (e) { setError(message(e)); setMigrationPlan(null); }
    finally { setMigrationBusy(false); }
  };
  const startMigration = async (targetNodeId: string) => {
    if (!token) return; setMigrationBusy(true); setError(""); setNotice("");
    try {
      const result = await startOperatorMigration(token, operator.id, targetNodeId);
      setMigration(result.migration); setMigrationPlan(result.plan); setNotice("迁移已启动，正在搬运数据；期间该账号短暂不可用，完成后客户端会自动重连。");
    } catch (e) { setError(message(e)); }
    finally { setMigrationBusy(false); }
  };

  return <div><div className="page-head"><div><p className="page-crumb"><Link className="link" to="/operators"><IconBack /><span style={{ marginLeft: ".3rem" }}>账号列表</span></Link></p><div className="row"><h1 className="page-title">{operator.username}</h1><span className={`badge ${lifecycle === "active" ? "ok" : lifecycle === "archived" ? "warn" : "neutral"}`}>{lifecycle === "active" ? "启用" : lifecycle === "archived" ? "已归档" : "已停用"}</span></div><p className="page-desc mono">{operator.id}</p></div><div className="row"><Link className="secondary" to={`/logs?operator=${encodeURIComponent(operator.username)}`}>查看日志</Link><button className="secondary" onClick={() => void refresh()} disabled={busy}><IconRefresh />刷新</button></div></div>
    {error && <p className="err">{error}</p>}{notice && <p className="ok">{notice}</p>}
    <div className="status-strip">
      <span className={`status-item${toneClass(nodeState.tone)}`}><span className="status-k">归属节点</span><span className="status-v">{nodeName} · {nodeState.label}</span></span>
      <span className="status-item"><span className="status-k">活跃会话</span><span className="status-v">{nodeError ? "不可用" : runningSessions}</span></span>
      <span className={`status-item${toneClass(quotaTone)}`}><span className="status-k">token 额度</span><span className="status-v">{nodeError ? "不可用" : tokenQuotaPercent === null ? "不限" : `${tokens(tokenQuotaUsed)} / ${tokens(tokenQuotaLimit)}（${tokenQuotaPercent}%）`}</span></span>
      <span className={`status-item${toneClass(workspaceTone)}`}><span className="status-k">工作区</span><span className="status-v">{nodeError ? "不可用" : `${bytes(workspaceUsed)} / ${workspaceLimit > 0 ? bytes(workspaceLimit) : "不限"}`}</span></span>
      <span className="status-item"><span className="status-k">最近登录</span><span className="status-v">{lastLogin === "-" ? "无记录" : time(lastLogin)}</span></span>
    </div>
    {nodeError && <p className="resource-warning">{nodeError}</p>}
    <nav className="tabs" role="tablist">{TABS.map((item) => <button key={item.id} className={`tab${tab === item.id ? " active" : ""}`} onClick={() => setTab(item.id)}>{item.label}</button>)}</nav>

    {tab === "account" && <section className="panel"><h3>登录与密码</h3><dl className="node-facts"><div><dt>账号</dt><dd>{operator.username}</dd></div><div><dt>Control sessions</dt><dd>{controlSessions}</dd></div><div><dt>最近登录</dt><dd>{lastLogin === "-" ? "-" : time(lastLogin)}</dd></div><div><dt>最近 Control session</dt><dd>{lastControlSession === "-" ? "-" : time(lastControlSession)}</dd></div><div><dt>创建时间</dt><dd>{time(operator.created_at)}</dd></div><div><dt>更新时间</dt><dd>{time(operator.updated_at)}</dd></div></dl><p className="muted">节点票为短期签发，不在此展示。重置密码会生成只显示一次的新密码，并吊销该账号全部 Control session，用户需要重新登录。</p><button onClick={() => setConfirm("reset")} disabled={busy}>重置密码</button></section>}

    {tab === "account" && <><section className="panel"><h3>生命周期</h3><p className="muted">当前状态：<b>{lifecycle === "active" ? "启用" : lifecycle === "suspended" ? "已停用" : "已归档"}</b>{lifecycle === "active" ? "，可正常登录和刷新节点票。" : lifecycle === "suspended" ? "，禁止登录，可恢复启用。" : "，禁止登录；工作区、会话记录和其他磁盘数据仍保留。"}</p><div className="row">{lifecycle !== "active" && <button disabled={busy} onClick={() => void setLifecycle("active")}>恢复启用</button>}{lifecycle !== "suspended" && <button className="danger" disabled={busy} onClick={() => setConfirm("suspend")}>停用账号</button>}{lifecycle !== "archived" && <button className="danger" disabled={busy} onClick={() => setConfirm("archive")}>归档账号</button>}</div></section><section className="panel"><h3>模型分组</h3>
        <p className="muted">决定这个账号在客户端能看到、能用哪些模型。不挂分组的账号落到平台默认分组；没设默认分组就是能看到全部模型。分组本身在「平台设置 → 模型分组」里维护，那里也能一次挂多个账号。</p>
        <p>当前：<b>{currentGroup ? currentGroup.name : "未挂分组（按平台默认分组）"}</b>{currentGroup && groupEmpty(currentGroup) && <span className="badge danger" style={{ marginLeft: ".5rem" }}>该分组两个引擎都是空清单，此账号没有模型可用</span>}</p>
        {currentGroup && !groupEmpty(currentGroup) && <p className="muted">可用模型：{(["claude", "codex"] as const).map((engine) => groupCount(currentGroup, engine) ? <span key={engine} style={{ marginRight: ".6rem" }}><b>{engine}</b> {groupCount(currentGroup, engine)} 个</span> : null)}</p>}
        <div className="row">
          <label style={{ flex: 1, maxWidth: 320 }}>分组
            <select value={currentGroupId} disabled={busy} onChange={(event) => void action(() => setOperatorModelGroup(token!, operator.id, event.target.value || null), event.target.value ? "模型分组已更新" : "已摘掉模型分组，该账号按平台默认分组算", "control")}>
              <option value="">不挂分组（按平台默认分组）</option>
              {groups.map((group) => <option key={group.id} value={group.id}>{group.name}{groupEmpty(group) ? " · 空清单" : ` · claude ${groupCount(group, "claude")} / codex ${groupCount(group, "codex")}`}</option>)}
            </select>
          </label>
        </div>
        <p className="muted">改完对新拉取的模型目录生效。已经开着的会话仍带着原来选中的模型，用户重开会话或重新选模型后才会受新分组约束。</p>
      </section><section className="panel danger-zone"><h3>永久删除账号</h3><p className="muted">归档用于保留磁盘数据。永久删除只删除 Control Plane 账号；节点数据仍需在「归属节点 → 数据清理」中单独处理。</p><button className="danger" onClick={() => setConfirm("delete")} disabled={busy}>永久删除账号</button></section></>}

    {tab === "node" && <>
        <section className="panel">
          <h3>迁移到其它节点</h3>
          <p className="muted">把账号从当前节点 {nodeName} 整个搬到目标节点：工作区文件、会话（含续聊）、SSH 主机与密钥、技能与 MCP 配置全部一起搬走。用户在客户端不用重新登录、不用改地址，只会在搬运期间短暂断连，之后自动重连到新节点。</p>
          <p className="resource-warning">迁移期间该账号不可用，请先让用户停掉正在跑的会话。源节点数据在迁移成功后仍然保留，确认无误前不要清理，需要时可手动收尾。</p>
          <div className="node-assignment-form">
            <NodeSelect nodes={nodes} value={currentTarget} onChange={setHomeNodeId} required disabled={migrationBusy} />
            <button className="secondary" disabled={migrationBusy || !currentTarget || currentTarget === operator.home_node_id} onClick={() => void runMigrationPlan(currentTarget)}>预检</button>
            <button disabled={migrationBusy || !currentTarget || currentTarget === operator.home_node_id || (plan !== null && blockers.length > 0)} onClick={() => void startMigration(currentTarget)}>迁移到该节点</button>
          </div>
          {plan && <div style={{ marginTop: ".6rem" }}>
            {blockers.length > 0
              ? <p className="err">预检未通过：{blockers.map((b) => ({ already_on_target_node: "目标节点与当前节点相同", source_node_offline: "源节点离线", target_node_offline: "目标节点离线", source_config_not_applied: "源节点配置未同步完成", target_config_not_applied: "目标节点配置未同步完成", source_node_missing: "源节点不存在", target_node_missing: "目标节点不存在", operators_root_mismatch: "两节点账号目录根不一致（会导致会话无法续聊）", target_node_required: "请选择目标节点" } as Record<string, string>)[b] || b).join("；")}</p>
              : <p className="ok">预检通过，可以开始迁移。</p>}
          </div>}
          {migration && <div style={{ marginTop: ".75rem" }}>
            <dl className="node-facts">
              <div><dt>状态</dt><dd><span className={`badge ${migration.state === "succeeded" ? "ok" : migration.state === "failed" ? "danger" : "warn"}`}>{migration.state === "succeeded" ? "已完成" : migration.state === "failed" ? "失败" : "进行中"}</span></dd></div>
              <div><dt>阶段</dt><dd>{{ preflight: "预检", freeze: "停源运行时", export: "导出源数据", fetch: "传输到控制面", provision: "目标节点供给账号", import: "落盘到目标节点", verify: "校验", flip: "切换归属", evict: "驱逐源连接", done: "完成" }[migration.phase] || migration.phase}</dd></div>
              <div><dt>源 → 目标</dt><dd className="mono">{migration.source_node_id} → {migration.target_node_id}</dd></div>
              <div><dt>归档大小</dt><dd>{migration.payload_bytes ? bytes(migration.payload_bytes) : "-"}</dd></div>
              <div><dt>开始</dt><dd>{time(migration.created_at)}</dd></div>
            </dl>
            {migration.error && <p className="err">失败原因：{migration.error}</p>}
            {migration.state === "running" && <p className="muted">正在搬运，页面每 2 秒自动刷新。</p>}
            <div className="row" style={{ marginTop: ".5rem" }}>
              <button className="secondary" disabled={migrationBusy} onClick={() => void refreshMigration()}>刷新进度</button>
              {migration.state === "succeeded" && <button className="danger" disabled={migrationBusy} onClick={() => void action(async () => { await cleanupMigratedSource(token!, { migrationId: migration.id }); }, "源节点数据已清理", "control")}>清理源节点数据</button>}
            </div>
          </div>}
        </section>
        <section className="panel">
          <h3 style={{ margin: 0 }}>仅改归属（不搬数据）</h3>
          <p className="muted">高级选项：只把账号的路由切到目标节点、让它在那边从零建一个空账号，<b>不搬任何工作区、会话或配置</b>。用户会得到一个空环境，通常只在目标节点数据本就不需要时使用。</p>
          {!showLegacyAssign
            ? <button className="secondary" disabled={busy} onClick={() => setShowLegacyAssign(true)}>展开仅改归属</button>
            : <div className="node-assignment-form">
                <NodeSelect nodes={nodes} value={homeNodeId} onChange={setHomeNodeId} required disabled={busy} />
                <button className="danger" disabled={busy || !homeNodeId || homeNodeId === operator.home_node_id} onClick={() => void action(() => assignOperatorNode(token!, operator.id, homeNodeId), "归属节点已更新；原节点数据未迁移。", "control")}>仅改归属，不搬数据</button>
              </div>}
        </section>
        <section className="panel"><h3>Linux 用户隔离</h3><p className="muted">节点第一次收到该账号投影时会自动创建 Linux 用户和 default 工作区。目录或沙箱异常时运行 Doctor，再用「修复目录权限」重试供给。</p><dl className="node-facts"><div><dt>Unix 用户</dt><dd>{pick(detail, "unix_user", "isolation.unix_user") || "未绑定"}</dd></div><div><dt>UID / GID</dt><dd>{pick(detail, "unix_uid", "isolation.unix_uid") ?? "-"} / {pick(detail, "unix_gid", "isolation.unix_gid") ?? "-"}</dd></div><div><dt>HOME</dt><dd className="mono">{pick(detail, "home_dir", "isolation.home_dir") || "-"}</dd></div></dl>{Object.keys(doctor).length > 0 && <p className={doctor.ok ? "ok" : "err"}>Doctor：{doctor.ok ? "全部通过" : (doctor.checks || []).filter((c: any) => !c.ok).map((c: any) => `${c.name}: ${c.detail || "失败"}`).join("；")}</p>}<div className="row" style={{ marginTop: ".75rem" }}><button className="secondary" disabled={busy} onClick={() => void action(() => doctorOperatorNode(token!, operator.id), "Doctor 检查完成")}>运行 Doctor</button><button className="secondary" disabled={busy} onClick={() => void action(() => provisionOperatorNode(token!, operator.id), "目录权限修复完成")}>修复目录权限</button></div></section>
        <section className="panel danger-zone"><h3>数据清理</h3><p className="resource-warning">清理直接发生在当前归属节点 {nodeName}，不可恢复。改派后要清理原节点数据，应先将账号临时改回原节点或使用节点应急 CLI。</p><div className="cleanup-options">{[["sessions", "会话与 turn 记录"], ["workspaces", "工作区文件"], ["runtime", "运行时进程与状态"], ["isolation", "Linux 用户与隔离绑定"]].map(([scope, label]) => <label key={scope}><input type="checkbox" checked={cleanupScopes.includes(scope)} onChange={() => toggleScope(scope)} /><span>{label}</span></label>)}</div><div className="row"><button className="secondary" disabled={busy} onClick={() => void action(() => stopOperatorNodeRuntime(token!, operator.id), "该账号运行时已停止")}>仅停止运行时</button><button className="danger" disabled={busy || !cleanupScopes.length} onClick={() => setConfirm("cleanup")}>清理所选节点数据</button></div></section>
      </>}

    {tab === "workspace" && <><section className="panel"><h3>会话</h3><p className="muted">账号在归属节点上的会话记录。默认只列真正跑过的会话——建了行却没发过消息、或 <code>/clear</code> 之后解绑的占位行不在其中；排障要确认某条行为什么存在时，勾上「显示占位记录」看全量。</p><div className="row" style={{ marginTop: ".25rem" }}><label className="checkbox-inline"><input type="checkbox" checked={showAllSessions} onChange={(event) => toggleSessionScope(event.target.checked)} />显示占位记录</label></div></section><div className="table-wrap"><table><thead><tr><th>ID</th><th>引擎</th><th>会话标识</th><th>工作区</th><th>状态</th><th>更新</th><th>操作</th></tr></thead><tbody>{sessions.map((s, i) => { const id = String(s.id || s.session_id || ""); const engine = String(s.engine || "").toLowerCase(); const resume = s.resume_id || s.sessionId || ""; return <tr key={id || i}><td className="mono">{id || "-"}</td><td><span className={`badge ${engine === "codex" ? "strong" : "neutral"}`}>{engineLabel(engine)}</span></td><td className="mono muted" title={String(resume || s.title || "")}>{resume || (s.title ? String(s.title) : <span className="muted">未建立</span>)}</td><td>{s.workspace_name || s.cwd || "-"}</td><td><span className={`badge ${s.status === "running" ? "warn" : s.status === "interrupted" ? "danger" : "neutral"}`}>{s.status === "interrupted" ? "已中断" : s.status === "running" ? "运行中" : "空闲"}</span></td><td>{time(s.updated_at || s.lastEventAt)}</td><td>{id && s.status === "running" ? <button className="danger sm" disabled={busy} onClick={() => void action(() => stopNodeSession(token!, operator.home_node_id || "", id), `会话 ${id} 已停止`)}>停止</button> : "-"}</td></tr>; })}{!sessions.length && <tr><td colSpan={7}><div className="empty">{showAllSessions ? "节点未返回会话" : "这个账号还没有跑过的会话"}</div></td></tr>}</tbody></table></div><div className="row" style={{ justifyContent: "space-between", margin: ".5rem 0 1rem" }}><span className="muted">共 {sessionTotal} 条，第 {Math.floor(sessionOffset / SESSION_PAGE_SIZE) + 1} 页</span><div className="row"><button className="secondary sm" disabled={busy || sessionOffset <= 0} onClick={() => gotoSessionPage(Math.max(0, sessionOffset - SESSION_PAGE_SIZE))}>上一页</button><button className="secondary sm" disabled={busy || sessionOffset + SESSION_PAGE_SIZE >= sessionTotal} onClick={() => gotoSessionPage(sessionOffset + SESSION_PAGE_SIZE)}>下一页</button></div></div><section className="panel"><h3>工作区与配额</h3><p className="muted">当前用量 <b>{bytes(pick(detail, "workspace_usage_bytes", "workspace.usage_bytes"))}</b> / {pick(detail, "workspace_quota_limit", "workspace.quota_limit") ? bytes(pick(detail, "workspace_quota_limit", "workspace.quota_limit")) : "不限"}</p><div className="row"><label>账号配额<select value={quotaMode} onChange={(e) => setQuotaMode(e.target.value as typeof quotaMode)}><option value="global">跟随节点默认</option><option value="custom">自定义</option><option value="unlimited">不限</option></select></label>{quotaMode === "custom" && <label>配额（MB）<input type="number" min="1" value={quotaMb} onChange={(e) => setQuotaMb(e.target.value)} /></label>}<button disabled={busy || quotaMode === "custom" && Number(quotaMb) <= 0} onClick={() => void action(() => setOperatorNodeWorkspaceQuota(token!, operator.id, quotaMode === "global" ? null : quotaMode === "unlimited" ? 0 : Number(quotaMb) * 1048576), "工作区配额已保存")}>保存配额</button><button className="secondary" onClick={() => setWorkspaceOpen(true)}>代建工作区</button></div></section><div className="table-wrap"><table><thead><tr><th>名称</th><th>路径</th><th>占用</th><th>创建时间</th></tr></thead><tbody>{workspaces.map((w, i) => <tr key={String(w.id || i)}><td>{w.name || "-"}</td><td className="mono muted">{w.path || "-"}</td><td>{bytes(w.usage_bytes)}</td><td>{time(w.created_at)}</td></tr>)}{!workspaces.length && <tr><td colSpan={4}><div className="empty">节点未返回工作区</div></td></tr>}</tbody></table></div><Modal open={workspaceOpen} title={`为 ${operator.username} 代建工作区`} onClose={() => setWorkspaceOpen(false)} footer={<><button className="secondary" onClick={() => setWorkspaceOpen(false)}>取消</button><button type="submit" form="workspace-form" disabled={busy || !workspaceName.trim()}>创建</button></>}><form id="workspace-form" onSubmit={(e: FormEvent) => { e.preventDefault(); void action(async () => { await createOperatorNodeWorkspace(token!, operator.id, workspaceName.trim()); setWorkspaceName(""); setWorkspaceOpen(false); }, "工作区已创建"); }}><label>工作区名<input autoFocus value={workspaceName} onChange={(e) => setWorkspaceName(e.target.value)} /></label></form></Modal></>}

    {tab === "usage" && <><section className="panel"><h3>token 额度（每档 5 小时）</h3><p className="muted">与共享订阅的 5 小时档同起同落。本档已用 <b>{tokens(pick(detail, "token_quota_used"))}</b> / {pick(detail, "token_quota_limit") ? tokens(pick(detail, "token_quota_limit")) : "不限"}{pick(detail, "token_quota_used_percent") != null && `（${pick(detail, "token_quota_used_percent")}%）`}{pick(detail, "token_quota_resets_at") ? `，${new Date(Number(pick(detail, "token_quota_resets_at")) * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 重置` : "，订阅窗口不可用，按最近 5 小时滚动统计"}</p><div className="row"><label>账号额度<select value={tokenQuotaMode} onChange={(e) => setTokenQuotaMode(e.target.value as typeof tokenQuotaMode)}><option value="global">跟随节点默认</option><option value="custom">自定义</option><option value="unlimited">不限</option></select></label>{tokenQuotaMode === "custom" && <label>每档上限（百万 token）<input type="number" min="0.1" step="0.1" value={tokenQuotaM} onChange={(e) => setTokenQuotaM(e.target.value)} /></label>}<button disabled={busy || tokenQuotaMode === "custom" && Number(tokenQuotaM) <= 0} onClick={() => void action(() => setOperatorNodeTokenQuota(token!, operator.id, tokenQuotaMode === "global" ? null : tokenQuotaMode === "unlimited" ? 0 : Math.round(Number(tokenQuotaM) * 1e6)), "token 额度已保存")}>保存额度</button></div><p className="muted">超额后该账号发不出新消息，正在进行的那一轮不打断。缓存读取占用量大头，配额前先看下面的实际用量。全员额度和默认值在「平台设置 → token 额度」里维护，那里也能一次改多个账号。</p></section><div className="row" style={{ marginBottom: ".75rem", marginTop: ".75rem" }}><label>统计范围<select value={usageDays} onChange={(e) => setUsageDays(Number(e.target.value))}><option value={7}>近 7 天</option><option value={30}>近 30 天</option><option value={90}>近 90 天</option></select></label><button className="secondary" disabled={busy} onClick={() => void loadUsage()}><IconRefresh />刷新用量</button></div>{usageError && <p className="resource-warning">{usageError}</p>}<div className="cards">{[["总 tokens", tokens(totals.total_tokens)], ["input", tokens(totals.input_tokens)], ["output", tokens(totals.output_tokens)], ["缓存命中", tokens(totals.cache_read_tokens)], ["缓存写入", tokens(totals.cache_creation_tokens)], ["cost (USD)", `$${Number(totals.total_cost_usd || 0).toFixed(4)}`], ["turns", String(totals.turns || 0)], ["有用量记录", String(totals.turns_with_usage || 0)]].map(([label, value]) => <div className="card" key={label}><div className="n">{value}</div><div className="l">{label}</div></div>)}</div><h3 style={{ fontSize: "14px", margin: "1.2rem 0 .6rem" }}>按日趋势</h3><div className="usage-bars">{daily.map((item, index) => { const dayTokens = Number(item.total_tokens || 0); const height = Math.round(dayTokens / maxDailyTokens * 100); const day = String(item.day || item.date || index); return <div className="usage-bar" key={day} title={`${day}: ${tokens(dayTokens)} tokens`}><div className="usage-bar-fill" style={{ height: `${Math.max(height, dayTokens ? 2 : 0)}%` }} /><div className="usage-bar-label">{day.length >= 5 ? day.slice(5) : day}</div></div>; })}</div>{!daily.length && <div className="empty">节点未返回日趋势</div>}<h3 style={{ fontSize: "14px", margin: "1.2rem 0 .6rem" }}>最近 turns</h3><div className="table-wrap"><table><thead><tr><th>时间</th><th>状态</th><th>模型</th><th>input</th><th>output</th><th>缓存命中</th><th>缓存写入</th><th>cost</th></tr></thead><tbody>{recentTurns.map((r, i) => <tr key={String(r.id || i)}><td>{time(r.created_at)}</td><td>{r.status || "-"}</td><td className="mono">{r.model || "-"}</td><td>{r.input_tokens ?? "-"}</td><td>{r.output_tokens ?? "-"}</td><td>{r.cache_read_tokens ?? "-"}</td><td>{r.cache_creation_tokens ?? "-"}</td><td>{r.total_cost_usd != null ? `$${Number(r.total_cost_usd).toFixed(4)}` : "-"}</td></tr>)}{!recentTurns.length && <tr><td colSpan={8}><div className="empty">节点未返回 turn 记录</div></td></tr>}</tbody></table></div></>}

    <ConfirmDialog open={confirm === "reset"} title={`重置 ${operator.username} 的密码？`} body="新密码只显示一次，该账号全部 Control session 立即失效。" confirmLabel="确认重置" busy={busy} onConfirm={() => { setConfirm(null); void action(async () => { const result = await resetOperatorPassword(token!, operator.id); setPassword(result.password || result.initial_password || ""); }, "密码已重置", "control"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "suspend"} title={`停用 ${operator.username}？`} body="停用后禁止登录和节点票刷新，可随时恢复启用。" confirmLabel="确认停用" danger busy={busy} onConfirm={() => { setConfirm(null); void setLifecycle("suspended"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "archive"} title={`归档 ${operator.username}？`} body="归档后禁止登录，但工作区、会话记录和其他磁盘数据保留；需要留底时应使用归档而不是删除。" confirmLabel="确认归档" danger busy={busy} onConfirm={() => { setConfirm(null); void setLifecycle("archived"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "delete"} title="永久删除账号" body="只删除 Control Plane 账号；节点数据请先在「归属节点 → 数据清理」中处理。" confirmLabel="永久删除" danger busy={busy} requiredInput={operator.username} inputLabel={`输入账号 ${operator.username} 以确认`} onConfirm={() => { setConfirm(null); void action(async () => { await deleteOperator(token!, operator.id); navigate("/operators"); }, "账号已删除", "control"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "cleanup"} title="永久清理节点数据" body={`将清理：${cleanupScopes.join("、")}。此操作不可恢复。`} confirmLabel="确认清理" danger busy={busy} requiredInput={operator.username} inputLabel={`输入账号 ${operator.username} 以确认`} onConfirm={() => { setConfirm(null); void action(async () => { await cleanupOperatorNodeData(token!, operator.id, cleanupScopes); setCleanupScopes([]); }, "节点数据已清理"); }} onCancel={() => setConfirm(null)} />
    {password && <PasswordModal operator={operator.username} password={password} onClose={() => setPassword("")} />}
  </div>;
}
