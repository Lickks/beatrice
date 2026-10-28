import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  assignOperatorNode, cleanupOperatorNodeData, createOperatorNodeWorkspace, deleteOperator,
  doctorOperatorNode, getOperator, getOperatorMigrationStatus, getOperatorNodeDetail, getOperatorNodeUsage,
  listNodes, planOperatorMigration, provisionOperatorNode, resetOperatorPassword,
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
import { Card, EmptyState, ErrorBar, Meter, PageBody, PageHeader, SettingsRow, SettingsSection, StatusDot, Switch, barLabelStep, type Tone } from "../components/ui";
import { IconBack, IconRefresh } from "../icons";
import "../styles/accounts.css";
import {
  CONFIRM_BODY, LIFECYCLE_DONE, lifecycleLabel, lifecycleOf, lifecycleTone, message, setOperatorLifecycle,
  type LifecycleTarget,
} from "./operatorShared";

type Tab = "overview" | "node" | "sessions" | "usage" | "workspace" | "danger";
const TABS: Array<{ id: Tab; label: string }> = [
  { id: "overview", label: "概况" }, { id: "node", label: "节点与迁移" }, { id: "sessions", label: "会话" },
  { id: "usage", label: "用量" }, { id: "workspace", label: "工作区与配额" }, { id: "danger", label: "危险操作" },
];
type Confirm = "reset" | "suspend" | "archive" | "delete" | "cleanup" | null;
type QuotaMode = "global" | "custom" | "unlimited";

function obj(value: unknown): AdminData { return value && typeof value === "object" && !Array.isArray(value) ? value as AdminData : {}; }
function pick(root: AdminData, ...paths: string[]): any { for (const path of paths) { let value: any = root; for (const part of path.split(".")) value = obj(value)[part]; if (value !== undefined && value !== null) return value; } return undefined; }
function rows(root: AdminData, ...paths: string[]): AdminData[] { for (const path of paths) { const value = pick(root, path); if (Array.isArray(value)) return value.map(obj); } return []; }
function bytes(value: unknown): string { const n = Number(value); if (!Number.isFinite(n)) return "不可用"; const units = ["B", "KB", "MB", "GB", "TB"]; let size = Math.max(0, n), i = 0; while (size >= 1024 && i < 4) { size /= 1024; i += 1; } return `${size.toFixed(i > 1 && size < 10 ? 1 : 0)} ${units[i]}`; }
function time(value: unknown): string { if (!value) return "-"; const d = new Date(String(value)); return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString("zh-CN", { hour12: false }); }
function tokens(value: unknown): string { const n = Number(value || 0); if (n >= 100000000) return `${(n / 100000000).toFixed(2)}亿`; if (n >= 10000) return `${(n / 10000).toFixed(2)}万`; return String(n); }
function controlError(error: unknown, userId: string): string { const text = message(error); return /user not found/i.test(text) ? `未找到账号（user_id: ${userId}）` : `账号信息加载失败：${text}`; }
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
  return <div className="quota-row mt-8"><div className="row between"><span>{bytes(done)} / {bytes(total)}{rate > 0 ? ` · ${bytes(rate)}/s · 约剩 ${duration((total - done) / rate)}` : ""}</span><strong>{percent}%</strong></div><progress max={100} value={percent} /></div>;
}

// 节点状态色 → 圆点色
const dotTone = (tone: string): Tone => (tone === "ok" ? "ok" : tone === "warn" ? "warn" : tone === "danger" ? "bad" : "off");
const MIGRATION_STATE: Record<string, [string, Tone]> = { succeeded: ["已完成", "ok"], failed: ["失败", "bad"], cancelled: ["已取消", "off"] };

function QuotaSelect({ mode, onMode }: { mode: QuotaMode; onMode: (m: QuotaMode) => void }) {
  return <select value={mode} onChange={(e) => onMode(e.target.value as QuotaMode)}><option value="global">跟随节点默认</option><option value="custom">自定义</option><option value="unlimited">不限</option></select>;
}

export default function OperatorDetailPage() {
  const { name: userId = "" } = useParams(); const { token } = useAuth(); const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const rawTab = params.get("tab");
  const tab: Tab = TABS.some((item) => item.id === rawTab) ? rawTab as Tab : "overview";
  const setTab = (next: Tab) => setParams(next === "overview" ? {} : { tab: next }, { replace: true });
  const [operator, setOperator] = useState<ControlPlaneOperator | null>(null); const [nodes, setNodes] = useState<ControlPlaneNode[]>([]); const [detail, setDetail] = useState<AdminData>({}); const [sessionData, setSessionData] = useState<AdminData>({}); const [nodeError, setNodeError] = useState("");
  const [homeNodeId, setHomeNodeId] = useState(""); const [error, setError] = useState(""); const [notice, setNotice] = useState(""); const [busy, setBusy] = useState(false); const [confirm, setConfirm] = useState<Confirm>(null); const [password, setPassword] = useState("");
  const [workspaceOpen, setWorkspaceOpen] = useState(false); const [workspaceName, setWorkspaceName] = useState(""); const [quotaMode, setQuotaMode] = useState<QuotaMode>("global"); const [quotaMb, setQuotaMb] = useState(""); const [tokenQuotaMode, setTokenQuotaMode] = useState<QuotaMode>("global"); const [tokenQuotaM, setTokenQuotaM] = useState("");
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
  useEffect(() => { if (tab !== "overview" || !token) return; void listModelGroups(token).then((result) => setGroups(result.groups || [])).catch((e) => setError(message(e))); }, [tab, token]);
  const action = async (fn: () => Promise<any>, ok: string, reload: "control" | "node" | "usage" = "node") => { setBusy(true); setError(""); setNotice(""); try { await fn(); setNotice(ok); if (reload === "control") await loadControl(); else if (reload === "usage") await loadUsage(); else await loadNode(true); } catch (e) { setError(message(e)); } finally { setBusy(false); } };
  if (!operator) return <div className="acc-body"><PageHeader title="账号" crumb={<Link className="link" to="/operators"><IconBack /><span>账号列表</span></Link>} /><PageBody>{error ? <ErrorBar onRetry={() => void refresh()}>{error}</ErrorBar> : <Card pad={false}><EmptyState loading /></Card>}</PageBody></div>;
  const ai = operator.kind === "ai";
  const assignedNode = nodes.find((node) => node.id === operator.home_node_id); const workspaces = rows(detail, "workspaces", "workspace.items"); const sessions = rows(sessionData, "sessions"); const sessionTotal = Number(pick(sessionData, "total")) || sessions.length; const doctor = obj(pick(detail, "doctor")); const totals = obj(pick(usage, "totals")); const daily = rows(usage, "daily"); const recentTurns = rows(usage, "recent_turns"); const lifecycle = lifecycleOf(operator); const lastLogin = metric(operator as AdminData, "last_login_at", "login.last_login_at"); const maxDailyTokens = Math.max(1, ...daily.map((item) => Number(item.total_tokens || 0)));
  const nodeLabel = (id: string) => nodes.find((node) => node.id === id)?.name || id;
  const nodeName = operator.home_node_name || assignedNode?.name || (operator.home_node_id ? operator.home_node_id : "未分配节点");
  const nodeState = assignedNode ? nodeStatus(assignedNode) : { label: operator.home_node_id ? "状态未知" : "未分配", tone: operator.home_node_id ? "danger" : "neutral" };
  // 活跃会话数取心跳快照（session_count，两引擎求和），不是数当前页——分页后那只能是页内条数。
  const runningSessions = metric(operator as AdminData, "session_count", "sessions");
  const tokenQuotaLimit = Number(pick(detail, "token_quota_limit") || 0); const tokenQuotaUsed = Number(pick(detail, "token_quota_used") || 0);
  const tokenQuotaPercent = tokenQuotaLimit > 0 ? Math.round(tokenQuotaUsed / tokenQuotaLimit * 100) : null;
  const workspaceUsed = Number(pick(detail, "workspace_usage_bytes") || 0); const workspaceLimit = Number(pick(detail, "workspace_quota_limit") || 0);
  const workspacePercent = workspaceLimit > 0 ? Math.round(workspaceUsed / workspaceLimit * 100) : null;
  // 模型分组：下拉框列表 + 当前分组。
  const currentGroupId = String((operator as AdminData).model_group_id || ""); const currentGroup = groups.find((group) => group.id === currentGroupId);
  const groupCount = (group: ModelGroup, engine: "claude" | "codex") => (group.model_ids?.[engine] || []).length;
  const groupEmpty = (group: ModelGroup) => !groupCount(group, "claude") && !groupCount(group, "codex");
  const currentTarget = homeNodeId; const plan = migrationPlan; const blockers = migrationPlan?.blockers || [];
  const setLifecycle = (target: LifecycleTarget) => action(() => setOperatorLifecycle(token!, operator.id, target), LIFECYCLE_DONE[target], "control");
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
  const [migrationLabel, migrationTone]: [string, Tone] = migration
    ? (MIGRATION_STATE[migration.state] ?? [migration.cancel_requested ? "正在取消…" : "进行中", "warn"]) : ["", "off"];

  return <div className="acc-body">
    <PageHeader
      crumb={<Link className="link" to="/operators"><IconBack /><span>账号列表</span></Link>}
      title={operator.username}
      desc={<>{ai ? "数字员工" : "真人"} · {lifecycleLabel(lifecycle)}</>}
      actions={<><Link className="btn secondary" to={`/logs?operator=${encodeURIComponent(operator.username)}`}>查看日志</Link><button className="secondary" onClick={() => void refresh()} disabled={busy}><IconRefresh />刷新</button></>}
    />
    {error && <ErrorBar onRetry={() => void refresh()}>{error}</ErrorBar>}{notice && <p className="ok">{notice}</p>}
    {nodeError && <p className="resource-warning">{nodeError}</p>}
    <nav className="tabs" role="tablist">{TABS.map((item) => <button key={item.id} role="tab" aria-selected={tab === item.id} className={`tab${tab === item.id ? " active" : ""}`} onClick={() => setTab(item.id)}>{item.label}</button>)}</nav>

    {tab === "overview" && <>
      <SettingsSection title="账号信息">
        <SettingsRow label="账号">{operator.username}</SettingsRow>
        <SettingsRow label="类型">{ai ? <span className="tag">数字员工</span> : "真人"}</SettingsRow>
        <SettingsRow label="归属节点"><StatusDot tone={dotTone(nodeState.tone)}>{nodeName} · {nodeState.label}</StatusDot><button className="quiet sm" onClick={() => setTab("node")}>节点与迁移</button></SettingsRow>
        <SettingsRow label="活跃会话">{nodeError ? "不可用" : runningSessions}</SettingsRow>
        <SettingsRow label="token 额度" desc="每档 5 小时">{nodeError ? "不可用" : tokenQuotaPercent === null ? "不限" : <span className="acc-meter"><Meter value={tokenQuotaPercent} warnAt={79} badAt={99} label={`${tokens(tokenQuotaUsed)} / ${tokens(tokenQuotaLimit)}（${tokenQuotaPercent}%）`} /></span>}</SettingsRow>
        <SettingsRow label="工作区用量">{nodeError ? "不可用" : workspacePercent === null ? `${bytes(workspaceUsed)} / 不限` : <span className="acc-meter"><Meter value={workspacePercent} warnAt={79} badAt={99} label={`${bytes(workspaceUsed)} / ${bytes(workspaceLimit)}`} /></span>}</SettingsRow>
        <SettingsRow label="创建时间">{time(operator.created_at)}</SettingsRow>
        <SettingsRow label="更新时间">{time(operator.updated_at)}</SettingsRow>
      </SettingsSection>

      <SettingsSection title="登录与密码">
        <SettingsRow label="最近登录">{lastLogin === "-" ? "无记录" : time(lastLogin)}</SettingsRow>
        {ai
          ? <SettingsRow label="密码" desc="数字员工不能用账号密码登录，没有密码可重置。" />
          : <SettingsRow label="密码" desc="重置后新密码只显示一次，旧的登录凭证立即失效。"><button onClick={() => setConfirm("reset")} disabled={busy}>重置密码</button></SettingsRow>}
      </SettingsSection>

      <SettingsSection title="生命周期">
        <SettingsRow label="当前状态" desc="停用 / 归档后禁止登录；归档保留磁盘数据。"><StatusDot tone={lifecycleTone(lifecycle)}>{lifecycleLabel(lifecycle)}</StatusDot></SettingsRow>
        <SettingsRow label="变更状态">
          {lifecycle !== "active" && <button disabled={busy} onClick={() => void setLifecycle("active")}>恢复启用</button>}
          {lifecycle !== "suspended" && <button className="danger" disabled={busy} onClick={() => setConfirm("suspend")}>停用账号</button>}
          {lifecycle !== "archived" && <button className="danger" disabled={busy} onClick={() => setConfirm("archive")}>归档账号</button>}
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="模型分组">
        <SettingsRow
          label="当前分组"
          desc={currentGroup && !groupEmpty(currentGroup) ? <>可用模型：{(["claude", "codex"] as const).map((engine) => groupCount(currentGroup, engine) ? <span key={engine} className="mr-8"><b>{engine}</b> {groupCount(currentGroup, engine)} 个</span> : null)}</> : undefined}
        >
          {currentGroup ? currentGroup.name : "未挂分组（按平台默认分组）"}
          {currentGroup && groupEmpty(currentGroup) && <StatusDot tone="bad">该分组两个引擎都是空清单，此账号没有模型可用</StatusDot>}
        </SettingsRow>
        <SettingsRow label="更换分组">
          <select value={currentGroupId} disabled={busy} onChange={(event) => void action(() => setOperatorModelGroup(token!, operator.id, event.target.value || null), event.target.value ? "模型分组已更新" : "已摘掉模型分组，该账号按平台默认分组算", "control")}>
            <option value="">不挂分组（按平台默认分组）</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}{groupEmpty(group) ? " · 空清单" : ` · claude ${groupCount(group, "claude")} / codex ${groupCount(group, "codex")}`}</option>)}
          </select>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title="Linux 用户隔离">
        <SettingsRow label="Unix 用户">{pick(detail, "unix_user", "isolation.unix_user") || "未绑定"}</SettingsRow>
        <SettingsRow label="UID / GID">{pick(detail, "unix_uid", "isolation.unix_uid") ?? "-"} / {pick(detail, "unix_gid", "isolation.unix_gid") ?? "-"}</SettingsRow>
        <SettingsRow label="HOME"><span className="mono">{pick(detail, "home_dir", "isolation.home_dir") || "-"}</span></SettingsRow>
        {Object.keys(doctor).length > 0 && <div className="acc-block"><p className={`m-0 ${doctor.ok ? "ok" : "err"}`}>Doctor：{doctor.ok ? "全部通过" : (doctor.checks || []).filter((c: any) => !c.ok).map((c: any) => `${c.name}: ${c.detail || "失败"}`).join("；")}</p></div>}
        <SettingsRow label="检查与修复" desc="Doctor 只读检查；修复目录权限会重设属主和 mode。"><button className="secondary" disabled={busy} onClick={() => void action(() => doctorOperatorNode(token!, operator.id), "Doctor 检查完成")}>运行 Doctor</button><button className="secondary" disabled={busy} onClick={() => void action(() => provisionOperatorNode(token!, operator.id), "目录权限修复完成")}>修复目录权限</button></SettingsRow>
      </SettingsSection>
    </>}

    {tab === "node" && <>
      <SettingsSection title="迁移到其它节点">
        <div className="acc-block"><p className="resource-warning">先在后台预拷贝，这段时间用户照常可用；最后切换时账号会断开一两分钟，正在跑的任务会被停掉，请先通知用户。迁完客户端自动连到新节点。源节点数据会保留，确认无误后再清理。</p></div>
        <SettingsRow label="当前归属"><StatusDot tone={dotTone(nodeState.tone)}>{nodeName} · {nodeState.label}</StatusDot></SettingsRow>
        <div className="acc-block">
          <div className="node-assignment-form">
            <NodeSelect nodes={nodes} value={currentTarget} onChange={setHomeNodeId} required disabled={migrationBusy} />
            <button className="secondary" disabled={migrationBusy || !currentTarget || currentTarget === operator.home_node_id} onClick={() => void runMigrationPlan(currentTarget)}>预检</button>
            <button disabled={migrationBusy || !currentTarget || currentTarget === operator.home_node_id || (plan !== null && blockers.length > 0)} onClick={() => void startMigration(currentTarget)}>迁移到该节点</button>
          </div>
          {plan && <div className="mt-8">
            {blockers.length > 0
              ? <p className="err">预检未通过：{blockers.map((b) => MIGRATION_BLOCKERS[b] || b).join("；")}</p>
              : <p className="ok">预检通过，可以开始迁移。{typeof plan.user_bytes === "number" ? `账号数据约 ${bytes(plan.user_bytes)}。` : ""}</p>}
            {plan.warnings.includes("disk_check_unavailable") && <p className="muted">没能检查磁盘空间，请自行确认目标节点空间充足。</p>}
          </div>}
        </div>
      </SettingsSection>

      {migration && <SettingsSection title="迁移进度">
        <SettingsRow label="状态"><StatusDot tone={migrationTone}>{migrationLabel}</StatusDot></SettingsRow>
        <SettingsRow label="阶段">{MIGRATION_PHASES[migration.phase] || migration.phase}</SettingsRow>
        <SettingsRow label="源 → 目标">{nodeLabel(migration.source_node_id)} → {nodeLabel(migration.target_node_id)}</SettingsRow>
        <SettingsRow label="文件数">{migration.files_total != null ? migration.files_total.toLocaleString("zh-CN") : "-"}</SettingsRow>
        <SettingsRow label="开始">{time(migration.created_at)}</SettingsRow>
        <SettingsRow label="结束">{migration.finished_at ? time(migration.finished_at) : migration.state === "running" ? "进行中" : "-"}</SettingsRow>
        <SettingsRow label="用时">{migrationElapsed(migration.created_at, migration.finished_at)}</SettingsRow>
        <div className="acc-block">
          <MigrationProgress migration={migration} />
          {migration.error && <p className="err">失败原因：{migration.error}</p>}
          {migration.state === "failed" && !migration.flipped && <p className="muted">已传到目标节点的部分保留着，再点「迁移到该节点」会接着传；不打算再迁就放弃续传，释放目标节点磁盘。</p>}
          <div className="row mt-8">
            {migration.state === "running" && MIGRATION_CANCELLABLE.has(migration.phase) && !migration.cancel_requested && <button className="secondary" disabled={migrationBusy} onClick={() => void action(async () => { setMigration((await cancelOperatorMigration(token!, migration.id)).migration); }, "已请求取消，目标节点上已传的部分会删掉", "control")}>取消迁移</button>}
            {migration.state === "failed" && !migration.flipped && <button className="secondary" disabled={migrationBusy || busy} onClick={() => void action(async () => { await discardMigrationStaging(token!, migration.id); }, "已清理目标节点上的暂存", "control")}>放弃续传</button>}
            {migration.state === "succeeded" && <button className="danger" disabled={migrationBusy} onClick={() => void action(async () => { await cleanupMigratedSource(token!, { migrationId: migration.id }); }, "源节点数据已清理", "control")}>清理源节点数据</button>}
          </div>
        </div>
      </SettingsSection>}

      <SettingsSection title="仅改归属（不搬数据）">
        <SettingsRow label="仅改归属" desc="不搬任何数据，用户在目标节点得到一个空环境。">
          {!showLegacyAssign && <button className="secondary" disabled={busy} onClick={() => setShowLegacyAssign(true)}>展开仅改归属</button>}
        </SettingsRow>
        {showLegacyAssign && <div className="acc-block"><div className="node-assignment-form">
          <NodeSelect nodes={nodes} value={homeNodeId} onChange={setHomeNodeId} required disabled={busy} />
          <button className="danger" disabled={busy || !homeNodeId || homeNodeId === operator.home_node_id} onClick={() => void action(() => assignOperatorNode(token!, operator.id, homeNodeId), "归属节点已更新；原节点数据未迁移。", "control")}>仅改归属，不搬数据</button>
        </div></div>}
      </SettingsSection>
    </>}

    {tab === "sessions" && <section className="sec bare">
      <h2>会话<span className="r">共 {sessionTotal} 条，第 {Math.floor(sessionOffset / SESSION_PAGE_SIZE) + 1} 页</span></h2>
      <div className="acc-toolbar"><span className="muted">显示占位记录</span><Switch label="显示占位记录" checked={showAllSessions} onChange={toggleSessionScope} /></div>
      <SessionTable rows={sessions.map((s) => fromNodeSession(s))} empty={showAllSessions ? "节点未返回会话" : "这个账号还没有跑过的会话"} />
      <div className="acc-pager"><span>每页 {SESSION_PAGE_SIZE} 条</span><div className="row"><button className="secondary sm" disabled={busy || sessionOffset <= 0} onClick={() => gotoSessionPage(Math.max(0, sessionOffset - SESSION_PAGE_SIZE))}>上一页</button><button className="secondary sm" disabled={busy || sessionOffset + SESSION_PAGE_SIZE >= sessionTotal} onClick={() => gotoSessionPage(sessionOffset + SESSION_PAGE_SIZE)}>下一页</button></div></div>
    </section>}

    {tab === "usage" && <>
      <section className="sec pb-0">
        <div className="acc-toolbar"><label className="checkbox-inline">统计范围<select value={usageDays} onChange={(e) => setUsageDays(Number(e.target.value))}><option value={7}>近 7 天</option><option value={30}>近 30 天</option><option value={90}>近 90 天</option></select></label><button className="secondary" disabled={busy} onClick={() => void loadUsage()}><IconRefresh />刷新用量</button></div>
        {usageError && <p className="resource-warning">{usageError}</p>}
      </section>
      <section className="sec"><h2>汇总</h2><div className="card">
        {[[["总 tokens", tokens(totals.total_tokens)], ["input", tokens(totals.input_tokens)], ["output", tokens(totals.output_tokens)], ["缓存命中", tokens(totals.cache_read_tokens)]], [["缓存写入", tokens(totals.cache_creation_tokens)], ["cost (USD)", `$${Number(totals.total_cost_usd || 0).toFixed(4)}`], ["turns", String(totals.turns || 0)], ["有用量记录", String(totals.turns_with_usage || 0)]]].map((line, i) => <div className="stat-grid acc-stats" key={i}>{line.map(([label, value]) => <div className="stat-cell" key={label}><div className="l">{label}</div><div className="v">{value}</div></div>)}</div>)}
      </div></section>
      <section className="sec"><h2>按日趋势</h2><div className="card">
        <div className="bars">{daily.map((item, index) => { const dayTokens = Number(item.total_tokens || 0); const height = Math.round(dayTokens / maxDailyTokens * 100); const day = String(item.day || item.date || index); return <div className="bar-col" key={day} title={`${day}: ${tokens(dayTokens)} tokens`}><div className="bar-plot"><div className="bar-fill" style={{ height: `${Math.max(height, dayTokens ? 2 : 0)}%` }} /></div><div className="bar-label">{index % barLabelStep(daily.length) === 0 && <span>{day.length >= 5 ? day.slice(5) : day}</span>}</div></div>; })}</div>
        {!daily.length && <EmptyState>节点未返回日趋势</EmptyState>}
      </div></section>
      <section className="sec"><h2>最近 turns</h2><div className="card"><div className="table-wrap"><table><thead><tr><th>时间</th><th>状态</th><th>模型</th><th>input</th><th>output</th><th>缓存命中</th><th>缓存写入</th><th>cost</th></tr></thead><tbody>{recentTurns.map((r, i) => <tr key={String(r.id || i)}><td>{time(r.created_at)}</td><td>{r.status || "-"}</td><td className="mono">{r.model || "-"}</td><td>{r.input_tokens ?? "-"}</td><td>{r.output_tokens ?? "-"}</td><td>{r.cache_read_tokens ?? "-"}</td><td>{r.cache_creation_tokens ?? "-"}</td><td>{r.total_cost_usd != null ? `$${Number(r.total_cost_usd).toFixed(4)}` : "-"}</td></tr>)}{!recentTurns.length && <tr><td colSpan={8}><EmptyState>节点未返回 turn 记录</EmptyState></td></tr>}</tbody></table></div></div></section>
    </>}

    {tab === "workspace" && <>
      <SettingsSection title="工作区与配额">
        <SettingsRow label="当前用量">{bytes(pick(detail, "workspace_usage_bytes", "workspace.usage_bytes"))} / {pick(detail, "workspace_quota_limit", "workspace.quota_limit") ? bytes(pick(detail, "workspace_quota_limit", "workspace.quota_limit")) : "不限"}</SettingsRow>
        <SettingsRow label="账号配额">
          <span className="acc-quota-inputs">
            <QuotaSelect mode={quotaMode} onMode={setQuotaMode} />
            {quotaMode === "custom" && <label className="checkbox-inline">配额（MB）<input type="number" min="1" value={quotaMb} onChange={(e) => setQuotaMb(e.target.value)} /></label>}
            <button disabled={busy || quotaMode === "custom" && Number(quotaMb) <= 0} onClick={() => void action(() => setOperatorNodeWorkspaceQuota(token!, operator.id, quotaMode === "global" ? null : quotaMode === "unlimited" ? 0 : Number(quotaMb) * 1048576), "工作区配额已保存")}>保存配额</button>
          </span>
        </SettingsRow>
        <SettingsRow label="代建工作区" desc="替该账号在其归属节点上新建一个工作区。"><button className="secondary" onClick={() => setWorkspaceOpen(true)}>代建工作区</button></SettingsRow>
      </SettingsSection>

      <section className="sec bare"><h2>工作区</h2><div className="table-wrap"><table><thead><tr><th>名称</th><th>路径</th><th>占用</th><th>创建时间</th></tr></thead><tbody>{workspaces.map((w, i) => <tr key={String(w.id || i)}><td>{w.name || "-"}</td><td className="mono muted">{w.path || "-"}</td><td>{bytes(w.usage_bytes)}</td><td>{time(w.created_at)}</td></tr>)}{!workspaces.length && <tr><td colSpan={4}><EmptyState>节点未返回工作区</EmptyState></td></tr>}</tbody></table></div></section>

      <SettingsSection title="token 额度（每档 5 小时）">
        <SettingsRow label="本档已用">{tokens(pick(detail, "token_quota_used"))} / {pick(detail, "token_quota_limit") ? tokens(pick(detail, "token_quota_limit")) : "不限"}{pick(detail, "token_quota_used_percent") != null && `（${pick(detail, "token_quota_used_percent")}%）`}{pick(detail, "token_quota_resets_at") ? `，${new Date(Number(pick(detail, "token_quota_resets_at")) * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 重置` : "，订阅窗口不可用，按最近 5 小时滚动统计"}</SettingsRow>
        <SettingsRow label="账号额度">
          <span className="acc-quota-inputs">
            <QuotaSelect mode={tokenQuotaMode} onMode={setTokenQuotaMode} />
            {tokenQuotaMode === "custom" && <label className="checkbox-inline">每档上限（百万 token）<input type="number" min="0.1" step="0.1" value={tokenQuotaM} onChange={(e) => setTokenQuotaM(e.target.value)} /></label>}
            <button disabled={busy || tokenQuotaMode === "custom" && Number(tokenQuotaM) <= 0} onClick={() => void action(() => setOperatorNodeTokenQuota(token!, operator.id, tokenQuotaMode === "global" ? null : tokenQuotaMode === "unlimited" ? 0 : Math.round(Number(tokenQuotaM) * 1e6)), "token 额度已保存")}>保存额度</button>
          </span>
        </SettingsRow>
      </SettingsSection>
    </>}

    {tab === "danger" && <>
      <SettingsSection title="数据清理">
        <div className="acc-block"><div className="cleanup-options">{[["sessions", "会话与 turn 记录"], ["workspaces", "工作区文件"], ["runtime", "运行时进程与状态"], ["isolation", "Linux 用户与隔离绑定"]].map(([scope, label]) => <label key={scope}><input type="checkbox" checked={cleanupScopes.includes(scope)} onChange={() => toggleScope(scope)} /><span>{label}</span></label>)}</div></div>
        <SettingsRow label="仅停止运行时" desc="不删数据，只停掉该账号在节点上的运行时进程。"><button className="secondary" disabled={busy} onClick={() => void action(() => stopOperatorNodeRuntime(token!, operator.id), "该账号运行时已停止")}>仅停止运行时</button></SettingsRow>
        <SettingsRow label="清理所选节点数据" desc={`清理 ${nodeName} 上勾选的范围，需输入账号名确认。`}><button className="danger" disabled={busy || !cleanupScopes.length} onClick={() => setConfirm("cleanup")}>清理所选节点数据</button></SettingsRow>
      </SettingsSection>
      <SettingsSection title="永久删除账号">
        <SettingsRow label="永久删除账号" desc="连同归属节点上的全部数据一并删除，不可恢复。"><button className="danger" onClick={() => setConfirm("delete")} disabled={busy}>永久删除账号</button></SettingsRow>
      </SettingsSection>
    </>}

    <Modal open={workspaceOpen} title={`为 ${operator.username} 代建工作区`} onClose={() => setWorkspaceOpen(false)} footer={<><button className="secondary" onClick={() => setWorkspaceOpen(false)}>取消</button><button type="submit" form="workspace-form" disabled={busy || !workspaceName.trim()}>创建</button></>}><form id="workspace-form" onSubmit={(e: FormEvent) => { e.preventDefault(); void action(async () => { await createOperatorNodeWorkspace(token!, operator.id, workspaceName.trim()); setWorkspaceName(""); setWorkspaceOpen(false); }, "工作区已创建"); }}><label>工作区名<input autoFocus value={workspaceName} onChange={(e) => setWorkspaceName(e.target.value)} /></label></form></Modal>
    <ConfirmDialog open={confirm === "reset"} title={`重置 ${operator.username} 的密码？`} body={CONFIRM_BODY.reset} confirmLabel="确认重置" busy={busy} onConfirm={() => { setConfirm(null); void action(async () => { const result = await resetOperatorPassword(token!, operator.id); setPassword(result.password || result.initial_password || ""); }, "密码已重置", "control"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "suspend"} title={`停用 ${operator.username}？`} body={CONFIRM_BODY.suspend} confirmLabel="确认停用" danger busy={busy} onConfirm={() => { setConfirm(null); void setLifecycle("suspended"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "archive"} title={`归档 ${operator.username}？`} body={CONFIRM_BODY.archive} confirmLabel="确认归档" danger busy={busy} onConfirm={() => { setConfirm(null); void setLifecycle("archived"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "delete"} title="永久删除账号" body="账号连同归属节点上的全部数据（工作区文件、会话记录、Linux 用户）一并永久删除，不可恢复。归属节点离线时删不掉，等节点恢复后再删。" confirmLabel="永久删除" danger busy={busy} requiredInput={operator.username} inputLabel={`输入账号 ${operator.username} 以确认`} onConfirm={() => { setConfirm(null); void action(async () => { await deleteOperator(token!, operator.id); navigate("/operators"); }, "账号已删除", "control"); }} onCancel={() => setConfirm(null)} />
    <ConfirmDialog open={confirm === "cleanup"} title="永久清理节点数据" body={`将清理 ${nodeName} 上的：${cleanupScopes.join("、")}。不可恢复。`} confirmLabel="确认清理" danger busy={busy} requiredInput={operator.username} inputLabel={`输入账号 ${operator.username} 以确认`} onConfirm={() => { setConfirm(null); void action(async () => { await cleanupOperatorNodeData(token!, operator.id, cleanupScopes); setCleanupScopes([]); }, "节点数据已清理"); }} onCancel={() => setConfirm(null)} />
    {password && <PasswordModal operator={operator.username} password={password} onClose={() => setPassword("")} />}
  </div>;
}
