import { Fragment, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  clearNodeClaudeAuth, clearNodeCodexAuth, deleteNode, getNode, getNodeClaudeUsage, getNodeCodexUsage, getNodePlatformSettings, getNodeRuntimeSnapshot,
  listNodeSessions, refreshNodeModelCatalog,
  syncNodeClaudeAuth, syncNodeCodexAuth, testNodeModelConnection, updateNode, verifyNodeClaudeAuth, verifyNodeCodexAuth,
  type AdminData, type CodexUsage, type ControlPlaneNode,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import SessionTable, { fromNodeSession } from "../components/SessionTable";
import { nodeStatus } from "../components/NodeSelect";
import {
  ENGINES, OperatorResourceDetails, bytes, count, daemonTone, diskText, dotTone, engineSplit, normalizeUser,
  number, obj, operatorSessionKeys, percent, pick, sum, time,
} from "../components/nodeResources";
import { Card, EmptyState, ErrorBar, Meter, PageBody, PageHeader, SettingsRow, SettingsSection, StatusDot, Switch, toast } from "../components/ui";
import { IconBack, IconChevron, IconRefresh } from "../icons";
import "../styles/nodes.css";

const SESSION_PAGE_SIZE = 50;
type Tab = "overview" | "accounts" | "sessions" | "auth" | "config";
const TABS: Array<{ id: Tab; label: string }> = [
  { id: "overview", label: "概览" }, { id: "accounts", label: "账号" }, { id: "sessions", label: "会话" },
  { id: "auth", label: "认证与模型" }, { id: "config", label: "节点配置" },
];
type SortKey = "name" | "cpu" | "memory" | "processes" | "sessions" | "disk" | "daemon" | "activity";
function rows(root: AdminData, ...paths: string[]): AdminData[] { for (const path of paths) { const value = pick(root, path); if (Array.isArray(value)) return value.map(obj); } return []; }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function Note({ value, tone = "warn" }: { value: ReactNode; tone?: "warn" | "bad" | "bare" }) { return value ? <div className={`nd-note ${tone}`}>{value}</div> : null; }
function Val({ children }: { children: ReactNode }) { return <span className="nd-val">{children}</span>; }
const USAGE_REASONS: Record<string, string> = {
  gateway: "节点当前是网关认证，没有订阅余量可看。",
  missing_credentials: "节点还没有同步 Claude 登录凭据。",
  unauthorized: "订阅凭据已失效，请重新同步节点 Claude 登录。",
  rate_limited: "上游用量端点限流，稍后再刷新。",
  empty: "上游没有返回可解析的用量窗口。",
};
const CODEX_USAGE_REASONS: Record<string, string> = {
  gateway_mode_no_subscription: "节点 Codex 当前是网关认证，没有订阅余量可看。",
  codex_usage_unavailable: "暂时读不到 Codex 订阅余量：节点还没同步 Codex 登录，或上游读取失败，稍后再刷新。",
};
/** 一条用量窗口：已用百分比 + 重置时间（epoch 秒）。窗口数据缺失时不渲染。字段名两个引擎不同，用 usedKey / resetKey 指定。 */
function QuotaRow({ label, window: win, usedKey = "utilization", resetKey = "resetsAt" }: { label: string; window: AdminData | null | undefined; usedKey?: string; resetKey?: string }) {
  const used = number(pick(obj(win), usedKey));
  if (used === null) return null;
  const resets = number(pick(obj(win), resetKey));
  return <SettingsRow label={label} desc={resets ? `重置于 ${time(resets * 1000)}` : undefined}><span className="nd-meter"><Meter value={used} label={`${used.toFixed(used >= 10 ? 0 : 1)}%`} /></span></SettingsRow>;
}
/** 订阅余量分区：标题 + 刷新、错误、不可用原因；可用时渲染 children。 */
function UsageSection({ title, usage, error, loading, reasons, onRefresh, children }: { title: string; usage: AdminData | null; error: string; loading: boolean; reasons: Record<string, string>; onRefresh: () => void; children: ReactNode }) {
  const available = pick(obj(usage), "available") === true;
  return <SettingsSection title={title}>
    <SettingsRow label="订阅余量" desc="5 小时 / 7 天窗口的已用比例"><button type="button" className="secondary" disabled={loading} onClick={onRefresh}><IconRefresh />{loading ? "刷新中..." : "刷新余量"}</button></SettingsRow>
    <Note value={error} />
    {!error && !available && <Note tone="bare" value={reasons[String(pick(obj(usage), "reason") || "")] || (loading ? "读取中…" : "订阅余量不可用。")} />}
    {available && children}
  </SettingsSection>;
}
function codexCredits(credits: AdminData | null | undefined): string { const c = obj(credits); if (c.unlimited === true) return "不限"; if (c.has_credits === false) return "无"; return c.balance != null ? String(c.balance) : "不可用"; }
/** 两个引擎的订阅凭据操作。Codex 验证结果 ok=false 时不抛错，这里转成报错；清除要先二次确认（见页面里的 ConfirmDialog）。 */
const CREDENTIALS = {
  claude: { dir: "~/.claude", sync: syncNodeClaudeAuth, verify: verifyNodeClaudeAuth, clear: clearNodeClaudeAuth },
  codex: {
    dir: "~/.codex", sync: syncNodeCodexAuth, clear: clearNodeCodexAuth,
    verify: async (token: string, nodeId: string) => { const result = await verifyNodeCodexAuth(token, nodeId); if (!result.verify?.ok) throw new Error(`Codex 凭据验证失败：${result.verify?.detail || "未知原因"}`); return result; },
  },
} as const;
/**
 * 配置同步异常时的告警文案，正常（已同步）返回 null 不占版面。
 *
 * 平时不需要盯：用户跨节点迁移的预检会因为「配置未同步完成」直接拦人
 * （见 operator_migration），那时得有个地方看到到底卡在哪，所以异常要露出来。
 */
function configSyncWarning(node: ControlPlaneNode): string | null {
  const desired = number(node.desired_config_revision), applied = number(node.applied_config_revision);
  if (node.config_sync_error) return `平台配置未同步到该节点：${String(node.config_sync_error)}`;
  if (desired !== null && applied !== null && desired !== applied) return `平台配置未同步到该节点：节点停在 r${applied}，目标 r${desired}。该节点上的账号暂时不能迁移。`;
  if (node.config_sync_status === "failed") return "平台配置未同步到该节点：最近一次应用失败。该节点上的账号暂时不能迁移。";
  return null;
}

export default function NodeDetailPage() {
  const { nodeId = "" } = useParams(); const { token } = useAuth();
  const [params, setParams] = useSearchParams();
  const tab: Tab = TABS.find((item) => item.id === params.get("tab"))?.id ?? "overview";
  const setTab = (next: Tab) => setParams(next === "overview" ? {} : { tab: next }, { replace: true });
  const [node, setNode] = useState<ControlPlaneNode | null>(null); const [runtime, setRuntime] = useState<AdminData>({}); const [sessionData, setSessionData] = useState<AdminData>({}); const [settings, setSettings] = useState<AdminData>({});
  const [runtimeError, setRuntimeError] = useState(""); const [settingsError, setSettingsError] = useState(""); const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  const [usage, setUsage] = useState<AdminData | null>(null); const [usageError, setUsageError] = useState(""); const [usageLoading, setUsageLoading] = useState(false);
  const [codexUsage, setCodexUsage] = useState<CodexUsage | null>(null); const [codexUsageError, setCodexUsageError] = useState(""); const [codexUsageLoading, setCodexUsageLoading] = useState(false);
  const [confirmCodexClear, setConfirmCodexClear] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const navigate = useNavigate();
  const [name, setName] = useState(""); const [publicUrl, setPublicUrl] = useState("");
  const [sessionOffset, setSessionOffset] = useState(0); const [liveOnly, setLiveOnly] = useState(false); const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<{ key: SortKey; direction: "asc" | "desc" }>({ key: "cpu", direction: "desc" });
  // 翻页只写这个 ref,不写 sessionOffset state 进 loadRuntime 的依赖 —— 否则每次翻页都会
  // 换掉 loadRuntime 的引用,连带 refresh 也换引用,顶层 effect 因此重跑一次额外的
  // loadNode() + loadRuntime(true)(refresh=true 是直打节点完整 probe,比翻页贵得多）。
  const sessionOffsetRef = useRef(0);
  const loadNode = useCallback(async () => { if (!token || !nodeId) return; const value = await getNode(token, nodeId); setNode(value); setName(value.name || ""); setPublicUrl(value.public_url || ""); }, [token, nodeId]);
  const loadRuntime = useCallback(async (refresh = false, offset = sessionOffsetRef.current) => { if (!token || !nodeId) return; try { const [snapshot, sessions] = await Promise.all([getNodeRuntimeSnapshot(token, nodeId, refresh), listNodeSessions(token, nodeId, SESSION_PAGE_SIZE, offset)]); setRuntime(snapshot); setSessionData(sessions); setRuntimeError(""); } catch (reason) { setRuntimeError(`运行数据不可用：${message(reason)}`); } }, [token, nodeId]);
  const gotoSessionPage = (offset: number) => { sessionOffsetRef.current = offset; setSessionOffset(offset); void loadRuntime(false, offset); };
  const loadUsage = useCallback(async (force = false) => { if (!token || !nodeId) return; setUsageLoading(true); try { setUsage(await getNodeClaudeUsage(token, nodeId, force)); setUsageError(""); } catch (reason) { setUsage(null); setUsageError(`订阅余量不可用：${message(reason)}`); } finally { setUsageLoading(false); } }, [token, nodeId]);
  const loadCodexUsage = useCallback(async () => { if (!token || !nodeId) return; setCodexUsageLoading(true); try { setCodexUsage(await getNodeCodexUsage(token, nodeId)); setCodexUsageError(""); } catch (reason) { setCodexUsage(null); setCodexUsageError(`订阅余量不可用：${message(reason)}`); } finally { setCodexUsageLoading(false); } }, [token, nodeId]);
  const loadSettings = useCallback(async (refresh = false) => { if (!token || !nodeId) return; try { setSettings(await getNodePlatformSettings(token, nodeId, refresh)); setSettingsError(""); } catch (reason) { setSettingsError(`节点诊断数据不可用：${message(reason)}`); } }, [token, nodeId]);
  const refresh = useCallback(async () => { setError(""); await Promise.all([loadNode().catch((reason) => setError(message(reason))), loadRuntime(true), loadSettings()]); }, [loadNode, loadRuntime, loadSettings]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { if (tab === "auth") { void loadUsage(); void loadCodexUsage(); } }, [tab, loadUsage, loadCodexUsage]);
  const action = async (fn: () => Promise<any>, ok: string, reload: "runtime" | "settings" | "node" = "settings") => { setBusy(true); setError(""); try { await fn(); toast(ok); if (reload === "runtime") await loadRuntime(true); else if (reload === "node") await loadNode(); else await loadSettings(true); } catch (reason) { setError(message(reason)); } finally { setBusy(false); } };
  const sessions = useMemo(() => rows(sessionData, "sessions"), [sessionData]); const sessionTotal = number(pick(sessionData, "total")) ?? sessions.length; const operators = useMemo(() => rows(runtime, "operators"), [runtime]);
  const users = useMemo(() => operators.map(normalizeUser), [operators]);
  // 会话行与快照里的活跃清单对账。「运行中」两边的键按引擎不同（Claude 落在会话行
  // title、Codex 落在 resume_id，见 nodeResources.operatorSessionKeys）。
  const liveKeys = useMemo(() => operatorSessionKeys(operators), [operators]);
  const isLive = useCallback((session: AdminData) => { const engine = String(session.engine || "claude"); const key = String(engine === "codex" ? session.resume_id || "" : session.title || ""); return key !== "" && liveKeys.get(engine)?.has(key) === true; }, [liveKeys]);
  const toggle = (key: string) => setExpanded((current) => { const next = new Set(current); next.has(key) ? next.delete(key) : next.add(key); return next; });
  // 会话行的 operator 是库里的 operator_id（op_…），那是实现细节；快照里有同一个
  // 账号的 display_name，翻成它再看。翻不到就原样显示，别把行做成空白。
  const operatorNames = useMemo(() => { const map = new Map<string, string>(); for (const user of users) map.set(user.id, user.name); for (const op of operators) { const display = pick(op, "display_name"); if (!display) continue; for (const key of [pick(op, "operator_id"), pick(op, "local_id"), pick(op, "name")]) if (key) map.set(String(key), String(display)); } return map; }, [users, operators]);
  const operatorLabel = useCallback((session: AdminData) => String(session.operator_name || operatorNames.get(String(session.operator || "")) || session.operator || "-"), [operatorNames]);
  if (!node) return <><PageHeader title="节点" crumb={<Link className="link" to="/nodes"><IconBack /><span>节点</span></Link>} /><PageBody>{error ? <ErrorBar onRetry={() => void refresh()}>{error}</ErrorBar> : <Card pad={false}><EmptyState loading /></Card>}</PageBody></>;
  const status = nodeStatus(node);
  const usersCount = Number(node.users_count || 0);
  const deleteBlock = status.tone === "ok" ? "在线节点不能删除，先停掉节点服务" : usersCount > 0 ? `节点上还有 ${usersCount} 个账号，先迁走` : "";
  const onDelete = () => { setConfirmDelete(false); void (async () => { setBusy(true); setError(""); try { if (node.status !== "disabled") await updateNode(token!, nodeId, { status: "disabled" }); await deleteNode(token!, nodeId); navigate("/nodes"); } catch (reason) { setError(message(reason)); setBusy(false); } })(); };
  const resource = obj(pick(runtime, "system", "server.system", "server.system.resource") || node.resource || {});
  const engines = obj(pick(settings, "engines") || {}); const engine = obj(pick(engines, "claude") || pick(settings, "engine") || {}); const subscription = obj(pick(engine, "subscription") || {});
  const memoryUsed = number(pick(resource, "memory.used_bytes", "memory_used_bytes")); const memoryTotal = number(pick(resource, "memory.total_bytes", "memory_total_bytes"));
  const diskUsed = number(pick(resource, "disk.used_bytes", "disk_used_bytes")); const diskTotal = number(pick(resource, "disk.total_bytes", "disk_total_bytes"));
  const cpuPercent = number(pick(resource, "cpu.usage_percent", "cpu_percent"));
  const memoryPercent = number(pick(resource, "memory.usage_percent", "memory_percent")) ?? (memoryUsed !== null && memoryTotal ? memoryUsed / memoryTotal * 100 : null);
  const diskPercent = number(pick(resource, "disk.usage_percent", "disk_percent")) ?? (diskUsed !== null && diskTotal ? diskUsed / diskTotal * 100 : null);
  const sessionCount = sum(users.map((user) => user.sessionCount)); const processCount = sum(users.map((user) => user.processes));
  const codexQuota = codexUsage?.available === true ? codexUsage : null;
  const visibleSessions = liveOnly ? sessions.filter(isLive) : sessions;
  const catalogOf = (engineKey: string) => { const bucket = obj(pick(settings, engineKey === "codex" ? "codex_catalog" : "catalog") || {}); return { source: pick(bucket, "source"), count: number(pick(bucket, "model_count")), error: pick(bucket, "error"), models: rows(bucket, "models") }; };
  const sortedUsers = [...users].sort((a, b) => { const value = (row: typeof a): string | number => sort.key === "name" ? row.name.toLocaleLowerCase() : sort.key === "cpu" ? row.cpu ?? -1 : sort.key === "memory" ? row.memory ?? -1 : sort.key === "processes" ? row.processes ?? -1 : sort.key === "sessions" ? row.sessionCount ?? row.sessions.length : sort.key === "disk" ? row.diskUsed ?? row.diskPercent ?? -1 : sort.key === "daemon" ? row.daemonsRunning : row.activity ? new Date(row.activity).getTime() || 0 : 0; const left = value(a), right = value(b); const compared = typeof left === "string" ? left.localeCompare(String(right), "zh-CN") : Number(left) - Number(right); return sort.direction === "asc" ? compared : -compared; });
  const changeSort = (key: SortKey) => setSort((current) => ({ key, direction: current.key === key && current.direction === "desc" ? "asc" : "desc" }));
  const sortHead = (label: string, key: SortKey) => <button type="button" className="sortb" onClick={() => changeSort(key)}>{label}{sort.key === key ? (sort.direction === "asc" ? " ↑" : " ↓") : ""}</button>;
  const syncWarning = configSyncWarning(node);
  const meterRow = (label: string, percentValue: number | null, text: string) => <SettingsRow label={label}>{percentValue === null ? <Val>不可用</Val> : <span className="nd-meter"><Meter value={percentValue} label={text} /></span>}</SettingsRow>;
  const refreshButton = (label: string) => <button type="button" className="secondary" onClick={() => void loadRuntime(true)} disabled={busy}><IconRefresh />{label}</button>;

  return <>
    <PageHeader
      crumb={<Link className="link" to="/nodes"><IconBack /><span>节点</span></Link>}
      title={node.name}
      count={<StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot>}
      desc={<span className="mono">{node.public_url || "未配置公开地址"} · 最后心跳 {time(node.last_heartbeat_at)} · {Number(node.users_count || operators.length)} 个账号</span>}
      actions={<button type="button" className="secondary" onClick={() => void refresh()} disabled={busy}><IconRefresh />刷新</button>}
    />
    <PageBody>
      {error && <ErrorBar onRetry={() => void refresh()}>{error}</ErrorBar>}
      {status.warning && <div className="card"><Note value={status.warning} /></div>}
      <nav className="tabs flush" role="tablist">{TABS.map((item) => <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} className={`tab${tab === item.id ? " active" : ""}`} onClick={() => setTab(item.id)}>{item.label}</button>)}</nav>
      {runtimeError && (tab === "overview" || tab === "accounts" || tab === "sessions") && <div className="card"><Note value={runtimeError} /></div>}

      {tab === "overview" && <SettingsSection title="运行状态">
        {meterRow("CPU", cpuPercent, `${cpuPercent === null ? "" : cpuPercent.toFixed(cpuPercent >= 10 ? 0 : 1)}%`)}
        {meterRow("内存", memoryPercent, memoryUsed !== null ? `${bytes(memoryUsed)} / ${bytes(memoryTotal)}` : percent(memoryPercent))}
        {meterRow("磁盘", diskPercent, diskUsed !== null ? `${bytes(diskUsed)} / ${bytes(diskTotal)}` : percent(diskPercent))}
        <SettingsRow label="会话"><Val>{sessionCount === null ? "不可用" : count(sessionCount)}</Val></SettingsRow>
        <SettingsRow label="进程"><Val>{processCount === null ? "不可用" : count(processCount)}</Val></SettingsRow>
        <SettingsRow label="最后心跳"><Val>{time(node.last_heartbeat_at)}</Val></SettingsRow>
        <SettingsRow label="采集时间" desc="立即采集会直接向节点拉取完整数据"><Val>{time(pick(runtime, "cached_at", "collected_at"))}</Val>{refreshButton("立即采集")}</SettingsRow>
      </SettingsSection>}

      {tab === "accounts" && <section className="sec">
        <div className="nd-bar"><span>{users.length} 个账号 · 点表头排序</span>{refreshButton("立即采集")}</div>
        <div className="card grid nd-acc">
          <div className="gr th"><span>{sortHead("账号", "name")}</span><span>{sortHead("daemon", "daemon")}</span><span>{sortHead("CPU", "cpu")}</span><span>{sortHead("内存（PSS）", "memory")}</span><span>{sortHead("进程", "processes")}</span><span>{sortHead("会话", "sessions")}</span><span>{sortHead("磁盘 / 配额", "disk")}</span><span>{sortHead("最近活动", "activity")}</span><span /></div>
          {sortedUsers.flatMap((user): ReactNode[] => { const open = expanded.has(user.id); return [
            <div className="gr" key={user.id}>
              <span className="name"><Link className="link" to={`/operators/${encodeURIComponent(user.id)}`}>{user.name}</Link></span>
              <span className="dm">{user.engines.map((item) => <span className={`badge ${daemonTone(item.daemon)}`} key={item.key} title={`${item.label} daemon ${item.daemon}`}>{item.label} {item.daemon}</span>)}</span>
              <span className="c" title={engineSplit(user, (item) => item.cpu, percent)}>{percent(user.cpu)}</span>
              <span className="c" title={engineSplit(user, (item) => item.memory, bytes)}>{bytes(user.memory)}</span>
              <span className="c" title={engineSplit(user, (item) => item.processes, count)}>{count(user.processes)}</span>
              <span className="c">{user.sessionCount === null ? "不可用" : count(user.sessionCount)}</span>
              <span className="c">{diskText(user)}</span>
              <span className="c">{time(user.activity)}</span>
              <button type="button" className="tg" aria-expanded={open} onClick={() => toggle(user.id)}>{open ? "收起" : "明细"}<IconChevron className={open ? "open" : undefined} /></button>
            </div>,
            ...(open ? [<div className="gr detail" key={`${user.id}:detail`}><OperatorResourceDetails user={user} /></div>] : []),
          ]; })}
          {!users.length && <EmptyState>快照中暂无账号资源数据</EmptyState>}
        </div>
      </section>}

      {tab === "sessions" && <section className="sec">
        <div className="nd-bar"><label className="nd-switch"><Switch checked={liveOnly} onChange={setLiveOnly} label="只看正在运行的" />只看正在运行的</label></div>
        <SessionTable showOperator rows={visibleSessions.map((session) => fromNodeSession(session, operatorLabel(session), isLive(session)))} empty={liveOnly ? "当前没有正在运行的会话" : "该节点还没有真实会话"} />
        <div className="pager">
          <span>共 {sessionTotal} 条，第 {Math.floor(sessionOffset / SESSION_PAGE_SIZE) + 1} 页{liveOnly ? `（本页 ${visibleSessions.length} 条在运行）` : ""}</span>
          <span className="sp" />
          <button type="button" className="secondary sm" disabled={busy || sessionOffset <= 0} onClick={() => gotoSessionPage(Math.max(0, sessionOffset - SESSION_PAGE_SIZE))}>上一页</button>
          <button type="button" className="secondary sm" disabled={busy || sessionOffset + SESSION_PAGE_SIZE >= sessionTotal} onClick={() => gotoSessionPage(sessionOffset + SESSION_PAGE_SIZE)}>下一页</button>
        </div>
      </section>}

      {tab === "auth" && <>
        {settingsError && <div className="card"><Note value={settingsError} /></div>}
        {ENGINES.map((item) => { const state = obj(pick(engines, item.key)); const bucket = catalogOf(item.key); const auth = item.key === "claude" ? engine : state; const sub = item.key === "claude" ? subscription : obj(pick(state, "subscription")); const cred = CREDENTIALS[item.key]; return <Fragment key={item.key}>
          <SettingsSection title={`${item.label} 认证与模型`}>
            <SettingsRow label="认证模式"><span className="tag">{pick(state, "mode") || "不可用"}</span><StatusDot tone={pick(state, "ready") ? "ok" : "bad"}>{pick(state, "status") || "不可用"}</StatusDot></SettingsRow>
            <SettingsRow label="目录来源"><Val>{bucket.source || "还没探过"}</Val></SettingsRow>
            <SettingsRow label="模型数"><Val>{bucket.count ?? "不可用"}</Val></SettingsRow>
            <SettingsRow label="凭据已配置"><Val>{pick(sub, "configured") === true ? (pick(auth, "mode") === "gateway" ? "已同步，当前未使用" : "是") : pick(auth, "mode") === "gateway" && pick(auth, "ready") ? "网关凭据就绪" : "否"}</Val></SettingsRow>
            <SettingsRow label="宿主目录"><Val>{pick(sub, "host_store.mounted") === true ? (pick(sub, "host_store.writable") === true ? "已挂载，可写" : "已挂载，不可写") : "未挂载"}{item.key === "codex" && pick(sub, "host_store.path") ? <><br /><span className="muted mono">{String(pick(sub, "host_store.path"))}</span></> : null}</Val></SettingsRow>
            {item.key === "claude" ? <SettingsRow label="订阅类型"><Val>{pick(sub, "subscription_type") || "不可用"}</Val></SettingsRow> : <><SettingsRow label="账号"><Val><span className="mono">{pick(sub, "account_id") || "不可用"}</span></Val></SettingsRow><SettingsRow label="套餐"><Val>{pick(sub, "plan_type") || "不可用"}</Val></SettingsRow></>}
            <SettingsRow label="过期时间"><Val>{time(pick(sub, "expires_at"))}</Val></SettingsRow>
            {pick(state, "error") && <Note value={String(pick(state, "error"))} />}
            {pick(auth, "mode") === "gateway" && pick(sub, "configured") === true && <Note value={`${item.label} 订阅已同步，但当前是网关认证。到「设置 → 模型与认证」切换后才会使用。`} />}
            {pick(sub, "host_store.mounted") === true && pick(sub, "host_store.writable") !== true && <Note value={String(pick(sub, "host_store.reason") || `宿主 ${item.label} 登录目录不可写，请以读写方式挂载 ${cred.dir}。`)} />}
            <SettingsRow label="凭据" desc={`节点上 ${cred.dir} 的登录凭据`}>
              <button type="button" className="secondary" disabled={busy} onClick={() => void action(() => cred.sync(token!, nodeId), `已从节点 ${item.label} 登录同步凭据`)}>从节点 {item.label} 登录同步</button>
              <button type="button" className="secondary" disabled={busy} onClick={() => void action(() => cred.verify(token!, nodeId), `${item.label} 凭据验证通过`)}>验证凭据</button>
              <button type="button" className="danger" disabled={busy} onClick={() => item.key === "codex" ? setConfirmCodexClear(true) : void action(() => cred.clear(token!, nodeId), `${item.label} 凭据已清除`)}>清除凭据</button>
            </SettingsRow>
            <SettingsRow label="模型目录" desc="让节点重新读取可用模型"><button type="button" className="secondary" disabled={busy} onClick={() => void action(() => refreshNodeModelCatalog(token!, nodeId), "模型目录已重新探测")}><IconRefresh />重新探测目录</button></SettingsRow>
          </SettingsSection>
          <section className="sec">
            <h2>{item.label} 模型</h2>
            <div className="card grid nd-models">
              {bucket.error && <Note value={String(bucket.error)} />}
              <div className="gr th"><span>模型</span><span>显示名</span><span>上下文</span><span>默认 effort</span><span>连接诊断</span></div>
              {bucket.models.map((model) => { const id = String(model.id || model.name || ""); return <div className="gr" key={id}>
                <span className="c"><code>{id}</code></span><span className="c">{model.display_name || model.name || "-"}</span><span className="c">{number(model.context_window)?.toLocaleString("zh-CN") || "不可用"}</span><span className="c">{model.default_effort || "-"}</span>
                <button type="button" className="secondary sm" disabled={busy || !id} onClick={() => void action(async () => { const result = await testNodeModelConnection(token!, nodeId, id); if (!result?.ok) throw new Error(String(result?.detail || result?.code || `${id} 连接测试失败`)); }, `${id} 连接测试通过`)}>测试</button>
              </div>; })}
              {!bucket.models.length && <EmptyState>节点未返回 {item.label} 模型目录</EmptyState>}
            </div>
          </section>
        </Fragment>; })}
        <UsageSection title="Claude 订阅余量" usage={usage} error={usageError} loading={usageLoading} reasons={USAGE_REASONS} onRefresh={() => void loadUsage(true)}>
          <SettingsRow label="套餐"><Val>{pick(obj(usage), "subscriptionType") || "不可用"}</Val></SettingsRow>
          <SettingsRow label="采集时间"><Val>{time(pick(obj(usage), "updatedAt"))}</Val></SettingsRow>
          <QuotaRow label="5 小时窗口" window={pick(obj(usage), "fiveHour")} /><QuotaRow label="本周总额" window={pick(obj(usage), "sevenDay")} />
          {rows(obj(usage), "scoped").map((row, index) => <QuotaRow key={index} label={`本周 · ${pick(row, "modelDisplayName") || "未知模型"}`} window={row} />)}
          {pick(obj(usage), "extraUsage.isEnabled") === true && <QuotaRow label="额外用量（usage credits）" window={obj(pick(obj(usage), "extraUsage"))} />}
        </UsageSection>
        <UsageSection title="Codex 订阅余量" usage={codexUsage} error={codexUsageError} loading={codexUsageLoading} reasons={CODEX_USAGE_REASONS} onRefresh={() => void loadCodexUsage()}>{codexQuota && <>
          {codexQuota.rate_limit?.limit_reached && <Note value="已触达 Codex 订阅用量上限，等窗口重置后才能继续用。" />}
          <SettingsRow label="套餐"><Val>{codexQuota.plan_type || "不可用"}</Val></SettingsRow>
          <SettingsRow label="额度（credits）"><Val>{codexCredits(codexQuota.credits)}</Val></SettingsRow>
          <QuotaRow label="5 小时窗口" window={codexQuota.rate_limit?.primary_window} usedKey="used_percent" resetKey="reset_at" />
          <QuotaRow label="7 天窗口" window={codexQuota.rate_limit?.secondary_window} usedKey="used_percent" resetKey="reset_at" /></>}</UsageSection>
      </>}

      {tab === "config" && <>
        <SettingsSection title="基本信息">
          <form onSubmit={(event) => { event.preventDefault(); void action(() => updateNode(token!, nodeId, { name: name.trim(), public_url: publicUrl.trim() }), "节点配置已保存", "node"); }}>
            <SettingsRow label="节点名称"><input className="sinput nd-in" value={name} onChange={(event) => setName(event.target.value)} required aria-label="节点名称" /></SettingsRow>
            <SettingsRow label="公开地址" desc="客户端直连节点用这个地址，填错会导致能登录但发不出消息。"><input className="sinput nd-in" value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} aria-label="公开地址" /></SettingsRow>
            <div className="nd-save"><button type="submit" disabled={busy || !name.trim()}>保存配置</button></div>
          </form>
          {syncWarning && <Note value={syncWarning} />}
        </SettingsSection>
        <SettingsSection title="删除节点">
          <SettingsRow label="删除节点" desc={deleteBlock || "节点记录和它的接入凭证一起删除，不可恢复。"}><button type="button" className="danger" disabled={busy || !!deleteBlock} title={deleteBlock || undefined} onClick={() => setConfirmDelete(true)}>删除节点</button></SettingsRow>
        </SettingsSection>
      </>}
    </PageBody>
    <ConfirmDialog open={confirmDelete} title={`删除节点 ${node.name}？`} body="节点记录和它的接入凭证一起删除，不可恢复。节点服务之后再报到，会重新进入待审批。" confirmLabel="永久删除" danger busy={busy} requiredInput={node.name} inputLabel={`输入节点名称 ${node.name} 以确认`} onConfirm={onDelete} onCancel={() => setConfirmDelete(false)} />
    <ConfirmDialog open={confirmCodexClear} title="清除节点 Codex 登录？" body={<p className="muted">会删除节点挂载目录里的 Codex 登录文件（auth.json），订阅模式下还会停掉正在跑的 Codex 进程。之后要在物理机重新执行 codex login，再点「从节点 Codex 登录同步」。</p>} confirmLabel="确认清除" danger busy={busy} onConfirm={() => { setConfirmCodexClear(false); void action(() => CREDENTIALS.codex.clear(token!, nodeId), "Codex 凭据已清除"); }} onCancel={() => setConfirmCodexClear(false)} />
  </>;
}
