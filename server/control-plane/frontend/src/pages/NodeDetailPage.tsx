import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  clearNodeClaudeAuth, clearNodeCodexAuth, deleteNode, getNode, getNodeClaudeUsage, getNodeCodexUsage, getNodePlatformSettings, getNodeRuntimeSnapshot,
  listNodeSessions, refreshNodeModelCatalog, stopNodeSession,
  syncNodeClaudeAuth, syncNodeCodexAuth, testNodeModelConnection, updateNode, verifyNodeClaudeAuth, verifyNodeCodexAuth,
  type AdminData, type CodexUsage, type ControlPlaneNode,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import { nodeStatus } from "../components/NodeSelect";
import {
  ENGINES, OperatorResourceDetails, bytes, count, daemonTone, diskText, engineSplit, normalizeUser,
  number, obj, operatorSessionKeys, percent, pick, sum, time,
} from "../components/nodeResources";
import { IconBack, IconRefresh } from "../icons";

const SESSION_PAGE_SIZE = 50;
type Tab = "resources" | "sessions" | "models" | "access";
const TABS: Array<{ id: Tab; label: string }> = [
  { id: "resources", label: "运行状态" }, { id: "sessions", label: "会话" },
  { id: "models", label: "模型与认证" }, { id: "access", label: "节点配置" },
];
function rows(root: AdminData, ...paths: string[]): AdminData[] { for (const path of paths) { const value = pick(root, path); if (Array.isArray(value)) return value.map(obj); } return []; }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
/** 一行要么是常规单元格，要么是横跨整行的明细行（span）。 */
type TableRow = { cells: ReactNode[]; span?: boolean };
function DataTable({ headers, data, empty }: { headers: string[]; data: TableRow[]; empty: string }) { return <div className="table-wrap"><table><thead><tr>{headers.map((header, index) => <th key={`${header}:${index}`}>{header}</th>)}</tr></thead><tbody>{data.map((row, index) => <tr key={index} className={row.span ? "resource-detail-row" : undefined}>{row.cells.map((cell, cellIndex) => <td key={cellIndex} colSpan={row.span ? headers.length : undefined}>{cell}</td>)}</tr>)}{!data.length && <tr><td colSpan={headers.length}><div className="empty">{empty}</div></td></tr>}</tbody></table></div>; }
function FieldError({ value }: { value: string }) { return value ? <p className="resource-warning">{value}</p> : null; }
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
function UsageMeter({ label, window: win, usedKey = "utilization", resetKey = "resetsAt" }: { label: string; window: AdminData | null | undefined; usedKey?: string; resetKey?: string }) {
  const used = number(pick(obj(win), usedKey));
  if (used === null) return null;
  const resets = number(pick(obj(win), resetKey));
  return <div className="quota-row"><div className="row" style={{ justifyContent: "space-between" }}><span>{label}</span><strong>{used.toFixed(used >= 10 ? 0 : 1)}%</strong></div><progress max={100} value={Math.min(100, Math.max(0, used))} />{resets ? <span className="muted">重置于 {time(resets * 1000)}</span> : null}</div>;
}
/** 订阅余量卡片外壳：标题 + 刷新、错误、不可用原因；可用时渲染 children。 */
function UsagePanel({ title, usage, error, loading, reasons, onRefresh, children }: { title: string; usage: AdminData | null; error: string; loading: boolean; reasons: Record<string, string>; onRefresh: () => void; children: ReactNode }) {
  const available = pick(obj(usage), "available") === true;
  return <section className="panel"><div className="row" style={{ justifyContent: "space-between" }}><div><h3>{title}</h3></div><button className="secondary" disabled={loading} onClick={onRefresh}><IconRefresh />{loading ? "刷新中..." : "刷新余量"}</button></div>
    <FieldError value={error} />
    {!error && !available && <p className="muted">{reasons[String(pick(obj(usage), "reason") || "")] || (loading ? "读取中…" : "订阅余量不可用。")}</p>}
    {available && children}
  </section>;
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
const SESSION_LABELS: Record<string, string> = { interrupted: "已中断", idle: "空闲" };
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
function sessionEngineLabel(value: unknown) { return String(value || "claude") === "codex" ? "Codex" : "Claude"; }

export default function NodeDetailPage() {
  const { nodeId = "" } = useParams(); const { token } = useAuth();
  const [tab, setTab] = useState<Tab>("resources"); const [node, setNode] = useState<ControlPlaneNode | null>(null); const [runtime, setRuntime] = useState<AdminData>({}); const [sessionData, setSessionData] = useState<AdminData>({}); const [settings, setSettings] = useState<AdminData>({});
  const [runtimeError, setRuntimeError] = useState(""); const [settingsError, setSettingsError] = useState(""); const [error, setError] = useState(""); const [notice, setNotice] = useState(""); const [busy, setBusy] = useState(false);
  const [usage, setUsage] = useState<AdminData | null>(null); const [usageError, setUsageError] = useState(""); const [usageLoading, setUsageLoading] = useState(false);
  const [codexUsage, setCodexUsage] = useState<CodexUsage | null>(null); const [codexUsageError, setCodexUsageError] = useState(""); const [codexUsageLoading, setCodexUsageLoading] = useState(false);
  const [confirmCodexClear, setConfirmCodexClear] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const navigate = useNavigate();
  const [name, setName] = useState(""); const [publicUrl, setPublicUrl] = useState("");
  const [sessionOffset, setSessionOffset] = useState(0); const [liveOnly, setLiveOnly] = useState(false); const [expanded, setExpanded] = useState<Set<string>>(new Set());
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
  useEffect(() => { if (tab === "models") { void loadUsage(); void loadCodexUsage(); } }, [tab, loadUsage, loadCodexUsage]);
  const action = async (fn: () => Promise<any>, ok: string, reload: "runtime" | "settings" | "node" = "settings") => { setBusy(true); setError(""); setNotice(""); try { await fn(); setNotice(ok); if (reload === "runtime") await loadRuntime(true); else if (reload === "node") await loadNode(); else await loadSettings(true); } catch (reason) { setError(message(reason)); } finally { setBusy(false); } };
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
  if (!node) return <p className={error ? "err" : "muted"}>{error || "加载中…"}</p>;
  const status = nodeStatus(node);
  const usersCount = Number(node.users_count || 0);
  const deleteBlock = status.tone === "ok" ? "在线节点不能删除，先停掉节点服务" : usersCount > 0 ? `节点上还有 ${usersCount} 个账号，先迁走` : "";
  const onDelete = () => { setConfirmDelete(false); void (async () => { setBusy(true); setError(""); try { if (node.status !== "disabled") await updateNode(token!, nodeId, { status: "disabled" }); await deleteNode(token!, nodeId); navigate("/resources"); } catch (reason) { setError(message(reason)); setBusy(false); } })(); };
  const resource = obj(pick(runtime, "system", "server.system", "server.system.resource") || node.resource || {});
  const engines = obj(pick(settings, "engines") || {}); const engine = obj(pick(engines, "claude") || pick(settings, "engine") || {}); const subscription = obj(pick(engine, "subscription") || {});
  const memoryUsed = number(pick(resource, "memory.used_bytes", "memory_used_bytes")); const memoryTotal = number(pick(resource, "memory.total_bytes", "memory_total_bytes")); const memoryPercent = number(pick(resource, "memory.usage_percent", "memory_percent")) ?? (memoryUsed !== null && memoryTotal ? memoryUsed / memoryTotal * 100 : null);
  const sessionCount = sum(users.map((user) => user.sessionCount)); const processCount = sum(users.map((user) => user.processes));
  const codexQuota = codexUsage?.available === true ? codexUsage : null;
  const visibleSessions = liveOnly ? sessions.filter(isLive) : sessions;
  const catalogOf = (engineKey: string) => { const bucket = obj(pick(settings, engineKey === "codex" ? "codex_catalog" : "catalog") || {}); return { source: pick(bucket, "source"), count: number(pick(bucket, "model_count")), error: pick(bucket, "error"), models: rows(bucket, "models") }; };
  // 账号行 + 展开明细行：明细行自己占一条横跨整行的表行。
  const accountRows: TableRow[] = [];
  for (const user of users) {
    const open = expanded.has(user.id);
    accountRows.push({ cells: [<Link className="link" to={`/operators/${encodeURIComponent(user.id)}`}><strong>{user.name}</strong></Link>, user.engines.map((item) => <span className={`badge ${daemonTone(item.daemon)}`} key={item.key} title={`${item.label} daemon ${item.daemon}`}>{item.label} {item.daemon}</span>), <span title={engineSplit(user, (item) => item.cpu, percent)}>{percent(user.cpu)}</span>, <span title={engineSplit(user, (item) => item.memory, bytes)}>{bytes(user.memory)}</span>, <span title={engineSplit(user, (item) => item.processes, count)}>{count(user.processes)}</span>, user.sessionCount === null ? "不可用" : count(user.sessionCount), diskText(user), time(user.activity), <button className="resource-workspace-toggle" aria-expanded={open} onClick={() => toggle(user.id)}>{open ? "收起" : "明细"}</button>] });
    if (open) accountRows.push({ cells: [<OperatorResourceDetails user={user} />], span: true });
  }
  const accountHeaders = ["账号", "daemon", "CPU", "内存（PSS）", "进程", "会话", "磁盘 / 配额", "最近活动", ""];
  return <div><div className="page-head"><div><p className="page-crumb"><Link className="link" to="/resources"><IconBack /><span style={{ marginLeft: ".3rem" }}>资源</span></Link></p><div className="row"><h1 className="page-title">{node.name}</h1><span className={`badge ${status.tone}`}>{status.label}</span></div><p className="page-desc mono">{node.id} · {node.public_url || "未配置公开地址"} · 最后心跳 {time(node.last_heartbeat_at)} · {Number(node.users_count || operators.length)} 个账号</p></div><div className="row"><button className="secondary" onClick={() => void refresh()} disabled={busy}><IconRefresh />刷新</button><button className="danger" disabled={busy || !!deleteBlock} title={deleteBlock || undefined} onClick={() => setConfirmDelete(true)}>删除节点</button></div></div>
    {error && <p className="err">{error}</p>}{notice && <p className="ok">{notice}</p>}{status.warning && <p className="resource-warning">{status.warning}</p>}
    <nav className="tabs" role="tablist">{TABS.map((item) => <button key={item.id} className={`tab${tab === item.id ? " active" : ""}`} onClick={() => setTab(item.id)}>{item.label}</button>)}</nav>

    {tab === "resources" && <><FieldError value={runtimeError} /><div className="resource-metrics">{[["CPU", percent(pick(resource, "cpu.usage_percent", "cpu_percent"))], ["内存", memoryUsed != null ? `${bytes(memoryUsed)} / ${bytes(memoryTotal)}` : "不可用"], ["磁盘", pick(resource, "disk.used_bytes", "disk_used_bytes") != null ? `${bytes(pick(resource, "disk.used_bytes", "disk_used_bytes"))} / ${bytes(pick(resource, "disk.total_bytes", "disk_total_bytes"))}` : "不可用"], ["会话", sessionCount === null ? "不可用" : count(sessionCount)], ["进程", processCount === null ? "不可用" : count(processCount)], ["采集时间", time(pick(runtime, "cached_at", "collected_at"))]].map(([label, value]) => <div className="resource-metric" key={label}><div className="resource-metric-head"><span>{label}</span><strong>{value}</strong></div></div>)}</div>
      <div className="row" style={{ marginBottom: ".75rem" }}><button className="secondary" onClick={() => void loadRuntime(true)} disabled={busy}><IconRefresh />立即采集</button></div>
      <DataTable headers={accountHeaders} empty="快照中暂无账号资源数据" data={accountRows} /></>}

    {tab === "sessions" && <><FieldError value={runtimeError} /><div className="row" style={{ marginBottom: ".75rem" }}><label className="row" style={{ gap: ".4rem" }}><input type="checkbox" checked={liveOnly} onChange={(event) => setLiveOnly(event.target.checked)} />只看正在运行的</label></div>
      <DataTable headers={["账号", "引擎", "标题 / 工作区", "状态", "最后更新", "操作"]} empty={liveOnly ? "当前没有正在运行的会话" : "该节点还没有真实会话"} data={visibleSessions.map((session) => { const id = String(session.id || session.session_id || session.sessionId || ""); const live = isLive(session); const raw = String(session.status || ""); const label = live ? "运行中" : SESSION_LABELS[raw] || raw || "空闲"; return { cells: [operatorLabel(session), <span className="badge neutral">{sessionEngineLabel(session.engine)}</span>, <span>{session.title || session.model || "-"}<br /><span className="muted mono">{session.workspace_name || session.cwd || "-"}</span></span>, <span className={`badge ${live ? "ok" : raw === "interrupted" ? "danger" : "neutral"}`}>{label}</span>, <span className="muted">{time(session.updated_at)}</span>, id ? <button className="danger sm" disabled={busy || !live} title={live ? undefined : "只有正在运行的会话可以停止"} onClick={() => void action(() => stopNodeSession(token!, nodeId, id), `会话 ${id} 已停止`, "runtime")}>停止</button> : "-"] }; })} />
      <div className="row" style={{ justifyContent: "space-between", marginTop: ".5rem" }}>
        <span className="muted">共 {sessionTotal} 条，第 {Math.floor(sessionOffset / SESSION_PAGE_SIZE) + 1} 页{liveOnly ? `（本页 ${visibleSessions.length} 条在运行）` : ""}</span>
        <div className="row">
          <button className="secondary sm" disabled={busy || sessionOffset <= 0} onClick={() => gotoSessionPage(Math.max(0, sessionOffset - SESSION_PAGE_SIZE))}>上一页</button>
          <button className="secondary sm" disabled={busy || sessionOffset + SESSION_PAGE_SIZE >= sessionTotal} onClick={() => gotoSessionPage(sessionOffset + SESSION_PAGE_SIZE)}>下一页</button>
        </div>
      </div>
      </>}

    {tab === "models" && <><FieldError value={settingsError} />
      {ENGINES.map((item) => { const state = obj(pick(engines, item.key)); const bucket = catalogOf(item.key); const auth = item.key === "claude" ? engine : state; const sub = item.key === "claude" ? subscription : obj(pick(state, "subscription")); const cred = CREDENTIALS[item.key]; return <section className="panel" key={item.key}><div className="row" style={{ justifyContent: "space-between" }}><div><h3>{item.label} 认证与模型</h3></div><div className="row"><span className="badge neutral">认证模式 {pick(state, "mode") || "不可用"}</span><span className={`badge ${pick(state, "ready") ? "ok" : "danger"}`}>{pick(state, "status") || "不可用"}</span></div></div>
        {pick(state, "error") && <p className="resource-warning">{String(pick(state, "error"))}</p>}
        <dl className="node-facts"><div><dt>目录来源</dt><dd>{bucket.source || "还没探过"}</dd></div><div><dt>模型数</dt><dd>{bucket.count ?? "不可用"}</dd></div><div><dt>凭据已配置</dt><dd>{pick(sub, "configured") === true ? (pick(auth, "mode") === "gateway" ? "已同步，当前未使用" : "是") : pick(auth, "mode") === "gateway" && pick(auth, "ready") ? "网关凭据就绪" : "否"}</dd></div><div><dt>宿主目录</dt><dd>{pick(sub, "host_store.mounted") === true ? (pick(sub, "host_store.writable") === true ? "已挂载，可写" : "已挂载，不可写") : "未挂载"}{item.key === "codex" && pick(sub, "host_store.path") ? <><br /><span className="muted mono">{String(pick(sub, "host_store.path"))}</span></> : null}</dd></div>{item.key === "claude" ? <div><dt>订阅类型</dt><dd>{pick(sub, "subscription_type") || "不可用"}</dd></div> : <><div><dt>账号</dt><dd className="mono">{pick(sub, "account_id") || "不可用"}</dd></div><div><dt>套餐</dt><dd>{pick(sub, "plan_type") || "不可用"}</dd></div></>}<div><dt>过期时间</dt><dd>{time(pick(sub, "expires_at"))}</dd></div></dl>
        {pick(auth, "mode") === "gateway" && pick(sub, "configured") === true && <p className="resource-warning">{item.label} 订阅已同步，但当前是网关认证。到「设置 → 模型与认证」切换后才会使用。</p>}
        {pick(sub, "host_store.mounted") === true && pick(sub, "host_store.writable") !== true && <p className="resource-warning">{String(pick(sub, "host_store.reason") || `宿主 ${item.label} 登录目录不可写，请以读写方式挂载 ${cred.dir}。`)}</p>}
        <div className="row" style={{ margin: ".75rem 0" }}><button className="secondary" disabled={busy} onClick={() => void action(() => refreshNodeModelCatalog(token!, nodeId), "模型目录已重新探测")}><IconRefresh />重新探测目录</button><button className="secondary" disabled={busy} onClick={() => void action(() => cred.sync(token!, nodeId), `已从节点 ${item.label} 登录同步凭据`)}>从节点 {item.label} 登录同步</button><button className="secondary" disabled={busy} onClick={() => void action(() => cred.verify(token!, nodeId), `${item.label} 凭据验证通过`)}>验证凭据</button><button className="danger" disabled={busy} onClick={() => item.key === "codex" ? setConfirmCodexClear(true) : void action(() => cred.clear(token!, nodeId), `${item.label} 凭据已清除`)}>清除凭据</button></div>
        {bucket.error && <p className="resource-warning">{String(bucket.error)}</p>}
        <DataTable headers={["模型", "显示名", "上下文", "默认 effort", "连接诊断"]} empty={`节点未返回 ${item.label} 模型目录`} data={bucket.models.map((model) => { const id = String(model.id || model.name || ""); return { cells: [<code>{id}</code>, model.display_name || model.name || "-", number(model.context_window)?.toLocaleString("zh-CN") || "不可用", model.default_effort || "-", <button className="secondary sm" disabled={busy || !id} onClick={() => void action(async () => { const result = await testNodeModelConnection(token!, nodeId, id); if (!result?.ok) throw new Error(String(result?.detail || result?.code || `${id} 连接测试失败`)); }, `${id} 连接测试通过`)}>测试</button>] }; })} />
      </section>; })}
      <UsagePanel title="Claude 订阅余量" usage={usage} error={usageError} loading={usageLoading} reasons={USAGE_REASONS} onRefresh={() => void loadUsage(true)}><dl className="node-facts"><div><dt>套餐</dt><dd>{pick(obj(usage), "subscriptionType") || "不可用"}</dd></div><div><dt>采集时间</dt><dd>{time(pick(obj(usage), "updatedAt"))}</dd></div></dl>
          <div className="quota-rows"><UsageMeter label="5 小时窗口" window={pick(obj(usage), "fiveHour")} /><UsageMeter label="本周总额" window={pick(obj(usage), "sevenDay")} />{rows(obj(usage), "scoped").map((row, index) => <UsageMeter key={index} label={`本周 · ${pick(row, "modelDisplayName") || "未知模型"}`} window={row} />)}{pick(obj(usage), "extraUsage.isEnabled") === true && <UsageMeter label="额外用量（usage credits）" window={obj(pick(obj(usage), "extraUsage"))} />}</div></UsagePanel>
      <UsagePanel title="Codex 订阅余量" usage={codexUsage} error={codexUsageError} loading={codexUsageLoading} reasons={CODEX_USAGE_REASONS} onRefresh={() => void loadCodexUsage()}>{codexQuota && <>
        {codexQuota.rate_limit?.limit_reached && <p className="resource-warning">已触达 Codex 订阅用量上限，等窗口重置后才能继续用。</p>}
        <dl className="node-facts"><div><dt>套餐</dt><dd>{codexQuota.plan_type || "不可用"}</dd></div><div><dt>额度（credits）</dt><dd>{codexCredits(codexQuota.credits)}</dd></div></dl>
        <div className="quota-rows"><UsageMeter label="5 小时窗口" window={codexQuota.rate_limit?.primary_window} usedKey="used_percent" resetKey="reset_at" /><UsageMeter label="7 天窗口" window={codexQuota.rate_limit?.secondary_window} usedKey="used_percent" resetKey="reset_at" /></div></>}</UsagePanel></>}
    <ConfirmDialog open={confirmDelete} title={`删除节点 ${node.name}？`} body="节点记录和它的接入凭证一起删除，不可恢复。节点服务之后再报到，会重新进入待审批。" confirmLabel="永久删除" danger busy={busy} requiredInput={node.name} inputLabel={`输入节点名称 ${node.name} 以确认`} onConfirm={onDelete} onCancel={() => setConfirmDelete(false)} />
    <ConfirmDialog open={confirmCodexClear} title="清除节点 Codex 登录？" body={<p className="muted">会删除节点挂载目录里的 Codex 登录文件（auth.json），订阅模式下还会停掉正在跑的 Codex 进程。之后要在物理机重新执行 codex login，再点「从节点 Codex 登录同步」。</p>} confirmLabel="确认清除" danger busy={busy} onConfirm={() => { setConfirmCodexClear(false); void action(() => CREDENTIALS.codex.clear(token!, nodeId), "Codex 凭据已清除"); }} onCancel={() => setConfirmCodexClear(false)} />

    {tab === "access" && <>
      <form className="panel" onSubmit={(event) => { event.preventDefault(); void action(() => updateNode(token!, nodeId, { name: name.trim(), public_url: publicUrl.trim() }), "节点配置已保存", "node"); }}><h3>节点配置</h3><p className="muted">客户端直连节点用这个地址，填错会导致能登录但发不出消息。</p><div className="row"><label>节点名称<input value={name} onChange={(event) => setName(event.target.value)} required /></label><label>公开地址<input value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} /></label></div><div className="row" style={{ marginTop: ".75rem" }}><button disabled={busy || !name.trim()}>保存配置</button></div></form>
      {configSyncWarning(node) ? <p className="resource-warning">{configSyncWarning(node)}</p> : null}
    </>}
  </div>;
}
