import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  assignOperatorNode, cleanupOperatorNodeData, createOperatorNodeWorkspace, deleteOperator,
  doctorOperatorNode, getOperator, getOperatorMigrationStatus, getOperatorNodeDetail, getOperatorNodeUsage,
  listNodes, planOperatorMigration, provisionOperatorNode, resetOperatorPassword, rpc,
  setOperatorNodeWorkspaceQuota, setOperatorNodeTokenQuota, listOperatorNodeSessions, startOperatorMigration,
  stopOperatorNodeRuntime, cleanupMigratedSource, cancelOperatorMigration, discardMigrationStaging,
  listModelGroups, setOperatorModelGroup, type AdminData, type ControlPlaneNode,
  type ControlPlaneOperator, type MigrationPlan, type ModelGroup, type OperatorMigration,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import SessionTable, { fromNodeSession } from "../components/SessionTable";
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
function controlError(error: unknown, userId: string): string { const text = message(error); return /user not found/i.test(text) ? `未找到账号（user_id: ${userId}）` : `账号信息加载失败：${text}`; }
function lifecycleOf(operator: ControlPlaneOperator): string { return String((operator as AdminData).lifecycle || (operator.active ? "active" : "suspended")); }
function metric(root: AdminData, ...paths: string[]): string { const value = pick(root, ...paths); return value === undefined || value === null ? "-" : String(value); }
const SESSION_PAGE_SIZE = 50;
const MIGRATION_PHASES: Record<string, string> = { preflight: "预检", provision: "目标节点准备账号", precopy: "预拷贝（用户照常可用）", freeze: "冻结账号（断开连接）", final: "补传冻结前的改动", commit: "落位到目标节点", verify: "校验", flip: "切换归属", evict: "驱逐源连接", done: "完成" };
const MIGRATION_CANCELLABLE = new Set(["preflight", "provision", "precopy"]);
const MIGRATION_BLOCKERS: Record<string, string> = { already_on_target_node: "目标节点与当前节点相同", source_node_offline: "源节点离线", target_node_offline: "目标节点离线", source_config_not_applied: "源节点配置未同步完成", target_config_not_applied: "目标节点配置未同步完成", source_node_missing: "源节点不存在", target_node_missing: "目标节点不存在", source_node_outdated: "源节点版本过旧，请先在「节点升级」里升级", target_node_outdated: "目标节点版本过旧，请先在「节点升级」里升级", operators_root_mismatch: "两节点账号目录根不一致（会导致会话无法续聊）", target_node_required: "请选择目标节点", target_disk_insufficient: "目标节点磁盘不够（要放一份账号数据，迁完还得剩 1 GB）" };
function duration(seconds: number): string { if (seconds < 60) return `${Math.max(1, Math.round(seconds))} 秒`; if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`; return `${Math.floor(seconds / 3600)} 小时 ${Math.round(seconds % 3600 / 60)} 分`; }
// 没结束的按到现在算，跟着进度轮询每 2 秒走一次。
function migrationElapsed(start?: string | null, end?: string | null): string { const ms = (end ? Date.parse(end) : Date.now()) - Date.parse(start || ""); return Number.isFinite(ms) ? duration(Math.max(0, ms) / 1000) : "-"; }
// 本轮同步的进度条。速率按本页看到的第一个样本算平均，换阶段 / 换轮重新起算。
function MigrationProgress({ migration }: { migration: OperatorMigration }) {
  const first = useRef<{ key: string; done: number; at: number } | null>(null);
  const total = Number(migration.bytes_total || 0); const done = Math.min(Number(migration.bytes_done || 0), total);
  const key = `${migration.id}:${migration.phase}:${total}`;
  if (!first.current || first.current.key !== key) first.current = { key, done, at: Date.now() };
  if (migration.state !== "running" || total <= 0) return null;
  const elapsed = (Date.now() - first.current.at) / 1000; const rate = elapsed >= 2 ? (done - first.current.done) / elapsed : 0;
  const percent = Math.floor(done / total * 100);
  return <div className="quota-row" style={{ marginTop: ".5rem" }}><div className="row" style={{ justifyContent: "space-between" }}><span>{bytes(done)} / {bytes(total)}{rate > 0 ? ` · ${bytes(rate)}/s · 约剩 ${duration((total - done) / rate)}` : ""}</span><strong>{percent}%</strong></div><progress max={100} value={percent} /></div>;
}
// 会话行记的 engine：cc-mgr 是 Claude 的历史引擎名（现在统一叫 claude），旧版用量记账行
// 记为 oneshot。映射到管理员认得的引擎名，原始值留在 title 里备查。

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
    const timer = window.setInterval(() => { if (!document.hidden) void refreshMigration(); }, 2000);
    return () => window.clearInterval(timer);
  }, [tab, migration?.state, refreshMigration]);
  useEffect(() => { if (tab !== "account" || !token) return; void listModelGroups(token).then((result) => setGroups(result.groups || [])).catch((e) => setError(message(e))); }, [tab, token]);
  const action = async (fn: () => Promise<any>, ok: string, reload: "control" | "node" | "usage" = "node") => { setBusy(true); setError(""); setNotice(""); try { await fn(); setNotice(ok); if (reload === "control") await loadControl(); else if (reload === "usage") await loadUsage(); else await loadNode(true); } catch (e) { setError(message(e)); } finally { setBusy(false); } };
  if (!operator) return <p className={error ? "err" : "muted"}>{error || "加载中…"}</p>;
  const assignedNode = nodes.find((node) => node.id === operator.home_node_id); const workspaces = rows(detail, "workspaces", "workspace.items"); const sessions = rows(sessionData, "sessions"); const sessionTotal = Number(pick(sessionData, "total")) || sessions.length; const doctor = obj(pick(detail, "doctor")); const totals = obj(pick(usage, "totals")); const daily = rows(usage, "daily"); const recentTurns = rows(usage, "recent_turns"); const lifecycle = lifecycleOf(operator); const lastLogin = metric(operator as AdminData, "last_login_at", "login.last_login_at"); const maxDailyTokens = Math.max(1, ...daily.map((item) => Number(item.total_tokens || 0)));
  // 顶部状态条：把「这账号现在怎么了」要用的几项拼在一行，进页面零点击就能看到。
  // 只有异常才染色（warn/danger），正常保持中性，免得一屏绿字反而看不出问题。
  const toneClass = (tone: string) => tone === "warn" || tone === "danger" ? ` ${tone}` : "";
  const nodeLabel = (id: string) => nodes.find((node) => node.id === id)?.name || id;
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
      setMigration(result.migration); setMigrationPlan(result.plan); setNotice("迁移已启动");
    } catch (e) { setError(message(e)); }
    finally { setMigrationBusy(false); }
  };

  return <div><div className="page-head"><div><p className="page-crumb"><Link className="link" to="/operators"><IconBack /><span style={{ marginLeft: ".3rem" }}>账号列表</span></Link></p><div className="row"><h1 className="page-title">{operator.username}</h1><span className={`badge ${lifecycle === "active" ? "ok" : lifecycle === "archived" ? "warn" : "neutral"}`}>{lifecycle === "active" ? "启用" : lifecycle === "archived" ? "已归档" : "已停用"}</span></div></div><div className="row"><Link className="secondary" to={`/logs?operator=${encodeURIComponent(operator.username)}`}>查看日志</Link><button className="secondary" onClick={() => void refresh()} disabled={busy}><IconRefresh />刷新</button></div></div>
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

    {tab === "account" && <section className="panel"><h3>登录与密码</h3><dl className="node-facts"><div><dt>账号</dt><dd>{operator.username}</dd></div><div><dt>最近登录</dt><dd>{lastLogin === "-" ? "-" : time(lastLogin)}</dd></div><div><dt>创建时间</dt><dd>{time(operator.created_at)}</dd></div><div><dt>更新时间</dt><dd>{time(operator.updated_at)}</dd></div></dl>{operator.kind === "ai" ? <p className="muted">数字员工不能用账号密码登录，没有密码可重置。</p> : <button onClick={() => setConfirm("reset")} disabled={busy}>重置密码</button>}</section>}

    {tab === "account" && <><section className="panel"><h3>生命周期</h3><div className="row">{lifecycle !== "active" && <button disabled={busy} onClick={() => void setLifecycle("active")}>恢复启用</button>}{lifecycle !== "suspended" && <button className="danger" disabled={busy} onClick={() => setConfirm("suspend")}>停用账号</button>}{lifecycle !== "archived" && <button className="danger" disabled={busy} onClick={() => setConfirm("archive")}>归档账号</button>}</div></section><section className="panel"><h3>模型分组</h3>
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
      </section><section className="panel danger-zone"><h3>永久删除账号</h3><button className="danger" onClick={() => setConfirm("delete")} disabled={busy}>永久删除账号</button></section></>}

    {tab === "node" && <>
        <section className="panel">
          <h3>迁移到其它节点</h3>
          <p className="resource-warning">先在后台预拷贝，这段时间用户照常可用；最后切换时账号会断开一两分钟，正在跑的任务会被停掉，请先通知用户。迁完客户端自动连到新节点。源节点数据会保留，确认无误后再清理。</p>
          <div className="node-assignment-form">
            <NodeSelect nodes={nodes} value={currentTarget} onChange={setHomeNodeId} required disabled={migrationBusy} />
            <button className="secondary" disabled={migrationBusy || !currentTarget || currentTarget === operator.home_node_id} onClick={() => void runMigrationPlan(currentTarget)}>预检</button>
            <button disabled={migrationBusy || !currentTarget || currentTarget === operator.home_node_id || (plan !== null && blockers.length > 0)} onClick={() => void startMigration(currentTarget)}>迁移到该节点</button>
          </div>
          {plan && <div style={{ marginTop: ".6rem" }}>
            {blockers.length > 0
              ? <p className="err">预检未通过：{blockers.map((b) => MIGRATION_BLOCKERS[b] || b).join("；")}</p>
              : <p className="ok">预检通过，可以开始迁移。{typeof plan.user_bytes === "number" ? `账号数据约 ${bytes(plan.user_bytes)}。` : ""}</p>}
            {plan.warnings.includes("disk_check_unavailable") && <p className="muted">没能检查磁盘空间，请自行确认目标节点空间充足。</p>}
          </div>}
          {migration && <div style={{ marginTop: ".75rem" }}>
            <dl className="node-facts">
              <div><dt>状态</dt><dd><span className={`badge ${migration.state === "succeeded" ? "ok" : migration.state === "failed" ? "danger" : migration.state === "cancelled" ? "neutral" : "warn"}`}>{migration.state === "succeeded" ? "已完成" : migration.state === "failed" ? "失败" : migration.state === "cancelled" ? "已取消" : migration.cancel_requested ? "正在取消…" : "进行中"}</span></dd></div>
              <div><dt>阶段</dt><dd>{MIGRATION_PHASES[migration.phase] || migration.phase}</dd></div>
              <div><dt>源 → 目标</dt><dd>{nodeLabel(migration.source_node_id)} → {nodeLabel(migration.target_node_id)}</dd></div>
              <div><dt>文件数</dt><dd>{migration.files_total != null ? migration.files_total.toLocaleString("zh-CN") : "-"}</dd></div>
              <div><dt>开始</dt><dd>{time(migration.created_at)}</dd></div>
              <div><dt>结束</dt><dd>{migration.finished_at ? time(migration.finished_at) : migration.state === "running" ? "进行中" : "-"}</dd></div>
              <div><dt>用时</dt><dd>{migrationElapsed(migration.created_at, migration.finished_at)}</dd></div>
            </dl>
            <MigrationProgress migration={migration} />
            {migration.error && <p className="err">失败原因：{migration.error}</p>}
            {migration.state === "failed" && !migration.flipped && <p className="muted">已传到目标节点的部分保留着，再点「迁移到该节点」会接着传；不打算再迁就放弃续传，释放目标节点磁盘。</p>}
            <div className="row" style={{ marginTop: ".5rem" }}>
              {migration.state === "running" && MIGRATION_CANCELLABLE.has(migration.phase) && !migration.cancel_requested && <button className="secondary" disabled={migrationBusy} onClick={() => void action(async () => { setMigration((await cancelOperatorMigration(token!, migration.id)).migration); }, "已请求取消，目标节点上已传的部分会删掉", "control")}>取消迁移</button>}
              {migration.state === "failed" && !migration.flipped && <button className="secondary" disabled={migrationBusy || busy} onClick={() => void action(async () => { await discardMigrationStaging(token!, migration.id); }, "已清理目标节点上的暂存", "control")}>放弃续传</button>}
              {migration.state === "succeeded" && <button className="danger" disabled={migrationBusy} onClick={() => void action(async () => { await cleanupMigratedSource(token!, { migrationId: migration.id }); }, "源节点数据已清理", "control")}>清理源节点数据</button>}
            </div>
          </div>}
        </section>
        <section className="panel">
          <h3 style={{ margin: 0 }}>仅改归属（不搬数据）</h3>
          <p className="muted">不搬任何数据，用户在目标节点得到一个空环境。</p>
          {!showLegacyAssign
            ? <button className="secondary" disabled={busy} onClick={() => setShowLegacyAssign(true)}>展开仅改归属</button>
            : <div className="node-assignment-form">
                <NodeSelect nodes={nodes} value={homeNodeId} onChange={setHomeNodeId} required disabled={busy} />
                <button className="danger" disabled={busy || !homeNodeId || homeNodeId === operator.home_node_id} onClick={() => void action(() => assignOperatorNode(token!, operator.id, homeNodeId), "归属节点已更新；原节点数据未迁移。", "control")}>仅改归属，不搬数据</button>
              </div>}
        </section>
        <section className="panel"><h3>Linux 用户隔离</h3><dl className="node-facts"><div><dt>Unix 用户</dt><dd>{pick(detail, "unix_user", "isolation.unix_user") || "未绑定"}</dd></div><div><dt>UID / GID</dt><dd>{pick(detail, "unix_uid", "isolation.unix_uid") ?? "-"} / {pick(detail, "unix_gid", "isolation.unix_gid") ?? "-"}</dd></div><div><dt>HOME</dt><dd className="mono">{pick(detail, "home_dir", "isolation.home_dir") || "-"}</dd></div></dl>{Object.keys(doctor).length > 0 && <p className={doctor.ok ? "ok" : "err"}>Doctor：{doctor.ok ? "全部通过" : (doctor.checks || []).filter((c: any) => !c.ok).map((c: any) => `${c.name}: ${c.detail || "失败"}`).join("；")}</p>}<div className="row" style={{ marginTop: ".75rem" }}><button className="secondary" disabled={busy} onClick={() => void action(() => doctorOperatorNode(token!, operator.id), "Doctor 检查完成")}>运行 Doctor</button><button className="secondary" disabled={busy} onClick={() => void action(() => provisionOperatorNode(token!, operator.id), "目录权限修复完成")}>修复目录权限</button></div></section>
        <section className="panel danger-zone"><h3>数据清理</h3><div className="cleanup-options">{[["sessions", "会话与 turn 记录"], ["workspaces", "工作区文件"], ["runtime", "运行时进程与状态"], ["isolation", "Linux 用户与隔离绑定"]].map(([scope, label]) => <label key={scope}><input type="checkbox" checked={cleanupScopes.includes(scope)} onChange={() => toggleScope(scope)} /><span>{label}</span></label>)}</div><div className="row"><button className="secondary" disabled={busy} onClick={() => void action(() => stopOperatorNodeRuntime(token!, operator.id), "该账号运行时已停止")}>仅停止运行时</button><button className="danger" disabled={busy || !cleanupScopes.length} onClick={() => setConfirm("cleanup")}>清理所选节点数据</button></div></section>
      </>}

    {tab === "workspace" && <><section className="panel"><h3>会话</h3><div className="row" style={{ marginTop: ".25rem" }}><label className="checkbox-inline"><input type="checkbox" checked={showAllSessions} onChange={(event) => toggleSessionScope(event.target.checked)} />显示占位记录</label></div></section><SessionTable rows={sessions.map((s) => fromNodeSession(s))} empty={showAllSessions ? "节点未返回会话" : "这个账号还没有跑过的会话"} /><div className="row" style={{ justifyContent: "space-between", margin: ".5rem 0 1rem" }}><span className="muted">共 {sessionTotal} 条，第 {Math.floor(sessionOffset / SESSION_PAGE_SIZE) + 1} 页</span><div className="row"><button className="secondary sm" disabled={busy || sessionOffset <= 0} onClick={() => gotoSessionPage(Math.max(0, sessionOffset - SESSION_PAGE_SIZE))}>上一页</button><button className="secondary sm" disabled={busy || sessionOffset + SESSION_PAGE_SIZE >= sessionTotal} onClick={() => gotoSessionPage(sessionOffset + SESSION_PAGE_SIZE)}>下一页</button></div></div><section className="panel"><h3>工作区与配额</h3><p className="muted">当前用量 <b>{bytes(pick(detail, "workspace_usage_bytes", "workspace.usage_bytes"))}</b> / {pick(detail, "workspace_quota_limit", "workspace.quota_limit") ? bytes(pick(detail, "workspace_quota_limit", "workspace.quota_limit")) : "不限"}</p><div className="row"><label>账号配额<select value={quotaMode} onChange={(e) => setQuotaMode(e.target.value as typeof quotaMode)}><option value="global">跟随节点默认</option><option value="custom">自定义</option><option value="unlimited">不限</option></select></label>{quotaMode === "custom" && <label>配额（MB）<input type="number" min="1" value={quotaMb} onChange={(e) => setQuotaMb(e.target.value)} /></label>}<button disabled={busy || quotaMode === "custom" && Number(quotaMb) <= 0} onClick={() => void action(() => setOperatorNodeWorkspaceQuota(token!, operator.id, quotaMode === "global" ? null : quotaMode === "unlimited" ? 0 : Number(quotaMb) * 1048576), "工作区配额已保存")}>保存配额</button><button className="secondary" onClick={() => setWorkspaceOpen(true)}>代建工作区</button></div></section><div className="table-wrap"><table><thead><tr><th>名称</th><th>路径</th><th>占用</th><th>创建时间</th></tr></thead><tbody>{workspaces.map((w, i) => <tr key={String(w.id || i)}><td>{w.name || "-"}</td><td className="mono muted">{w.path || "-"}</td><td>{bytes(w.usage_bytes)}</td><td>{time(w.created_at)}</td></tr>)}{!workspaces.length && <tr><td colSpan={4}><div className="empty">节点未返回工作区</div></td></tr>}</tbody></table></div><Modal open={workspaceOpen} title={`为 ${operator.username} 代建工作区`} onClose={() => setWorkspaceOpen(false)} footer={<><button className="secondary" onClick={() => setWorkspaceOpen(false)}>取消</button><button type="submit" form="workspace-form" disabled={busy || !workspaceName.trim()}>创建</button></>}><form id="workspace-form" onSubmit={(e: FormEvent) => { e.preventDefault(); void action(async () => { await createOperatorNodeWorkspace(token!, operator.id, workspaceName.trim()); setWorkspaceName(""); setWorkspaceOpen(false); }, "工作区已创建"); }}><label>工作区名<input autoFocus value={workspaceName} onChange={(e) => setWorkspaceName(e.target.value)} /></label></form></Modal></>}

    {tab === "usage" && <><section className="panel"><h3>token 额度（每档 5 小时）</h3><p className="muted">本档已用 <b>{tokens(pick(detail, "token_quota_used"))}</b> / {pick(detail, "token_quota_limit") ? tokens(pick(detail, "token_quota_limit")) : "不限"}{pick(detail, "token_quota_used_percent") != null && `（${pick(detail, "token_quota_used_percent")}%）`}{pick(detail, "token_quota_resets_at") ? `，${new Date(Number(pick(detail, "token_quota_resets_at")) * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 重置` : "，订阅窗口不可用，按最近 5 小时滚动统计"}</p><div className="row"><label>账号额度<select value={tokenQuotaMode} onChange={(e) => setTokenQuotaMode(e.target.value as typeof tokenQuotaMode)}><option value="global">跟随节点默认</option><option value="custom">自定义</option><option value="unlimited">不限</option></select></label>{tokenQuotaMode === "custom" && <label>每档上限（百万 token）<input type="number" min="0.1" step="0.1" value={tokenQuotaM} onChange={(e) => setTokenQuotaM(e.target.value)} /></label>}<button disabled={busy || tokenQuotaMode === "custom" && Number(tokenQuotaM) <= 0} onClick={() => void action(() => setOperatorNodeTokenQuota(token!, operator.id, tokenQuotaMode === "global" ? null : tokenQuotaMode === "unlimited" ? 0 : Math.round(Number(tokenQuotaM) * 1e6)), "token 额度已保存")}>保存额度</button></div></section><div className="row" style={{ marginBottom: ".75rem", marginTop: ".75rem" }}><label>统计范围<select value={usageDays} onChange={(e) => setUsageDays(Number(e.target.value))}><option value={7}>近 7 天</option><option value={30}>近 30 天</option><option value={90}>近 90 天</option></select></label><button className="secondary" disabled={busy} onClick={() => void loadUsage()}><IconRefresh />刷新用量</button></div>{usageError && <p className="resource-warning">{usageError}</p>}<div className="cards">{[["总 tokens", tokens(totals.total_tokens)], ["input", tokens(totals.input_tokens)], ["output", tokens(totals.output_tokens)], ["缓存命中", tokens(totals.cache_read_tokens)], ["缓存写入", tokens(totals.cache_creation_tokens)], ["cost (USD)", `$${Number(totals.total_cost_usd || 0).toFixed(4)}`], ["turns", String(totals.turns || 0)], ["有用量记录", String(totals.turns_with_usage || 0)]].map(([label, value]) => <div className="card" key={label}><div className="n">{value}</div><div className="l">{label}</div></div>)}</div><h3 style={{ fontSize: "14px", margin: "1.2rem 0 .6rem" }}>按日趋势</h3><div className="usage-bars">{daily.map((item, index) => { const dayTokens = Number(item.total_tokens || 0); const height = Math.round(dayTokens / maxDailyTokens * 100); const day = String(item.day || item.date || index); return <div className="usage-bar" key={day} title={`${day}: ${tokens(dayTokens)} tokens`}><div className="usage-bar-fill" style={{ height: `${Math.max(height, dayTokens ? 2 : 0)}%` }} /><div className="usage-bar-label">{day.length >= 5 ? day.slice(5) : day}</div></div>; })}</div>{!daily.length && <div className="empty">节点未返回日趋势</div>}<h3 style={{ fontSize: "14px", margin: "1.2rem 0 .6rem" }}>最近 turns</h3><div className="table-wrap"><table><thead><tr><th>时间</th><th>状态</th><th>模型</th><th>input</th><th>output</th><th>缓存命中</th><th>缓存写入</th><th>cost</th></tr></thead><tbody>{recentTurns.map((r, i) => <tr key={String(r.id || i)}><td>{time(r.created_at)}</td><td>{r.status || "-"}</td><td className="mono">{r.model || "-"}</td><td>{r.input_tokens ?? "-"}</td><td>{r.output_tokens ?? "-"}</td><td>{r.cache_read_tokens ?? "-"}</td><td>{r.cache_creation_tokens ?? "-"}</td><td>{r.total_cost_usd != null ? `$${Number(r.total_cost_usd).toFixed(4)}` : "-"}</td></tr>)}{!recentTurns.length && <tr><td colSpan={8}><div className="empty">节点未返回 turn 记录</div></td></tr>}</tbody></table></div></>}

    <ConfirmDialog open={confirm === "reset"} title={`重置 ${operator.username} 的密码？`} body="新密码只显示一次，旧的登录凭证立即失效。" confirmLabel="确认重置" busy={busy} onConfirm={() => { setConfirm(null); void action(async () => { const result = await resetOperatorPassword(token!, operator.id); setPassword(result.password || result.initial_password || ""); }, "密码已重置", "control"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "suspend"} title={`停用 ${operator.username}？`} body="停用后禁止登录和节点票刷新，可随时恢复启用。" confirmLabel="确认停用" danger busy={busy} onConfirm={() => { setConfirm(null); void setLifecycle("suspended"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "archive"} title={`归档 ${operator.username}？`} body="归档后禁止登录，磁盘数据保留。" confirmLabel="确认归档" danger busy={busy} onConfirm={() => { setConfirm(null); void setLifecycle("archived"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "delete"} title="永久删除账号" body="账号连同归属节点上的全部数据（工作区文件、会话记录、Linux 用户）一并永久删除，不可恢复。归属节点离线时删不掉，等节点恢复后再删。" confirmLabel="永久删除" danger busy={busy} requiredInput={operator.username} inputLabel={`输入账号 ${operator.username} 以确认`} onConfirm={() => { setConfirm(null); void action(async () => { await deleteOperator(token!, operator.id); navigate("/operators"); }, "账号已删除", "control"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "cleanup"} title="永久清理节点数据" body={`将清理 ${nodeName} 上的：${cleanupScopes.join("、")}。不可恢复。`} confirmLabel="确认清理" danger busy={busy} requiredInput={operator.username} inputLabel={`输入账号 ${operator.username} 以确认`} onConfirm={() => { setConfirm(null); void action(async () => { await cleanupOperatorNodeData(token!, operator.id, cleanupScopes); setCleanupScopes([]); }, "节点数据已清理"); }} onCancel={() => setConfirm(null)} />
    {password && <PasswordModal operator={operator.username} password={password} onClose={() => setPassword("")} />}
  </div>;
}
