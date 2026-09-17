import { ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  clearNodeClaudeAuth, getNode, getNodeClaudeUsage, getNodePlatformSettings, getNodeRuntimeSnapshot,
  listNodeSessions, refreshNodeModelCatalog, rotateNodeCredential, stopNodeSession,
  syncNodeClaudeAuth, testNodeModelConnection, updateNode, verifyNodeClaudeAuth,
  type AdminData, type ControlPlaneNode,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import NodeCredentialModal from "../components/NodeCredentialModal";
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
  { id: "models", label: "模型与认证" }, { id: "access", label: "节点接入" },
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
/** 一条用量窗口：已用百分比 + 重置时间。窗口数据缺失时不渲染。 */
function UsageMeter({ label, window: win }: { label: string; window: AdminData | null | undefined }) {
  const used = number(pick(obj(win), "utilization"));
  if (used === null) return null;
  const resets = number(pick(obj(win), "resetsAt"));
  return <div className="quota-row"><div className="row" style={{ justifyContent: "space-between" }}><span>{label}</span><strong>{used.toFixed(used >= 10 ? 0 : 1)}%</strong></div><progress max={100} value={Math.min(100, Math.max(0, used))} />{resets ? <span className="muted">重置于 {time(resets * 1000)}</span> : null}</div>;
}
function credentialStatus(node: ControlPlaneNode) { const status = nodeStatus(node); if (status.tone === "ok") return "节点持续通过凭证认证并上报心跳"; if (node.last_heartbeat_at) return `最近一次通过认证的心跳：${time(node.last_heartbeat_at)}`; return "尚无可验证的认证心跳"; }
/** 配置同步：控制面推的 revision 与节点实际应用的 revision 对账。 */
function syncState(node: ControlPlaneNode): { label: string; tone: string } {
  const desired = number(node.desired_config_revision), applied = number(node.applied_config_revision);
  if (node.config_sync_error) return { label: "同步失败", tone: "danger" };
  if (desired !== null && applied !== null && desired !== applied) return { label: `未同步（节点停在 r${applied}，目标 r${desired}）`, tone: "warn" };
  if (!desired) return { label: "还没有下发的配置", tone: "neutral" };
  return { label: "已同步", tone: "ok" };
}
const SESSION_LABELS: Record<string, string> = { interrupted: "已中断", idle: "空闲" };
function sessionEngineLabel(value: unknown) { return String(value || "claude") === "codex" ? "Codex" : "Claude"; }

export default function NodeDetailPage() {
  const { nodeId = "" } = useParams(); const { token } = useAuth();
  const [tab, setTab] = useState<Tab>("resources"); const [node, setNode] = useState<ControlPlaneNode | null>(null); const [runtime, setRuntime] = useState<AdminData>({}); const [sessionData, setSessionData] = useState<AdminData>({}); const [settings, setSettings] = useState<AdminData>({});
  const [runtimeError, setRuntimeError] = useState(""); const [settingsError, setSettingsError] = useState(""); const [error, setError] = useState(""); const [notice, setNotice] = useState(""); const [busy, setBusy] = useState(false);
  const [usage, setUsage] = useState<AdminData | null>(null); const [usageError, setUsageError] = useState(""); const [usageLoading, setUsageLoading] = useState(false);
  const [name, setName] = useState(""); const [publicUrl, setPublicUrl] = useState(""); const [rotateOpen, setRotateOpen] = useState(false); const [credential, setCredential] = useState("");
  const [sessionOffset, setSessionOffset] = useState(0); const [liveOnly, setLiveOnly] = useState(false); const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const loadNode = useCallback(async () => { if (!token || !nodeId) return; const value = await getNode(token, nodeId); setNode(value); setName(value.name || ""); setPublicUrl(value.public_url || ""); }, [token, nodeId]);
  const loadRuntime = useCallback(async (refresh = false, offset = sessionOffset) => { if (!token || !nodeId) return; try { const [snapshot, sessions] = await Promise.all([getNodeRuntimeSnapshot(token, nodeId, refresh), listNodeSessions(token, nodeId, SESSION_PAGE_SIZE, offset)]); setRuntime(snapshot); setSessionData(sessions); setRuntimeError(""); } catch (reason) { setRuntimeError(`运行数据不可用：${message(reason)}`); } }, [token, nodeId, sessionOffset]);
  const gotoSessionPage = (offset: number) => { setSessionOffset(offset); void loadRuntime(false, offset); };
  const loadUsage = useCallback(async (force = false) => { if (!token || !nodeId) return; setUsageLoading(true); try { setUsage(await getNodeClaudeUsage(token, nodeId, force)); setUsageError(""); } catch (reason) { setUsage(null); setUsageError(`订阅余量不可用：${message(reason)}`); } finally { setUsageLoading(false); } }, [token, nodeId]);
  const loadSettings = useCallback(async (refresh = false) => { if (!token || !nodeId) return; try { setSettings(await getNodePlatformSettings(token, nodeId, refresh)); setSettingsError(""); } catch (reason) { setSettingsError(`节点诊断数据不可用：${message(reason)}`); } }, [token, nodeId]);
  const refresh = useCallback(async () => { setError(""); await Promise.all([loadNode().catch((reason) => setError(message(reason))), loadRuntime(true), loadSettings()]); }, [loadNode, loadRuntime, loadSettings]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { if (tab === "models") void loadUsage(); }, [tab, loadUsage]);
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
  const status = nodeStatus(node); const sync = syncState(node); const resource = obj(pick(runtime, "system", "server.system", "server.system.resource") || node.resource || {});
  const engines = obj(pick(settings, "engines") || {}); const engine = obj(pick(engines, "claude") || pick(settings, "engine") || {}); const subscription = obj(pick(engine, "subscription") || {});
  const memoryUsed = number(pick(resource, "memory.used_bytes", "memory_used_bytes")); const memoryTotal = number(pick(resource, "memory.total_bytes", "memory_total_bytes")); const memoryPercent = number(pick(resource, "memory.usage_percent", "memory_percent")) ?? (memoryUsed !== null && memoryTotal ? memoryUsed / memoryTotal * 100 : null);
  const sessionCount = sum(users.map((user) => user.sessionCount)); const processCount = sum(users.map((user) => user.processes));
  const visibleSessions = liveOnly ? sessions.filter(isLive) : sessions;
  const catalogOf = (engineKey: string) => { const bucket = obj(pick(settings, engineKey === "codex" ? "codex_catalog" : "catalog") || {}); return { source: pick(bucket, "source"), count: number(pick(bucket, "model_count")), error: pick(bucket, "error"), models: rows(bucket, "models") }; };
  // 账号行 + 展开明细行：明细行自己占一条横跨整行的表行。
  const accountRows: TableRow[] = [];
  for (const user of users) {
    const open = expanded.has(user.id);
    accountRows.push({ cells: [<Link className="link" to={`/operators/${encodeURIComponent(user.id)}`}><strong>{user.name}</strong></Link>, user.engines.map((item) => <span className={`badge ${daemonTone(item.daemon)}`} key={item.key} title={`${item.label} daemon ${item.daemon}`}>{item.label} {item.daemon}</span>), <span title={engineSplit(user, (item) => item.cpu, percent)}>{percent(user.cpu)}</span>, <span title={engineSplit(user, (item) => item.memory, bytes)}>{bytes(user.memory)}</span>, <span title={engineSplit(user, (item) => item.processes, count)}>{count(user.processes)}</span>, user.sessionCount === null ? "不可用" : count(user.sessionCount), diskText(user), time(user.activity), <button className="resource-workspace-toggle" aria-expanded={open} onClick={() => toggle(user.id)}>{open ? "收起" : "明细"}</button>] });
    if (open) accountRows.push({ cells: [<OperatorResourceDetails user={user} />], span: true });
  }
  const accountHeaders = ["账号", "daemon", "CPU", "RSS", "进程", "会话", "磁盘 / 配额", "最近活动", ""];
  return <div><div className="page-head"><div><p className="page-crumb"><Link className="link" to="/resources"><IconBack /><span style={{ marginLeft: ".3rem" }}>资源</span></Link></p><div className="row"><h1 className="page-title">{node.name}</h1><span className={`badge ${status.tone}`}>{status.label}</span></div><p className="page-desc mono">{node.id} · {node.public_url || "未配置公开地址"} · 最后心跳 {time(node.last_heartbeat_at)} · {Number(node.users_count || operators.length)} 个账号</p></div><button className="secondary" onClick={() => void refresh()} disabled={busy}><IconRefresh />刷新</button></div>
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
      <p className="muted">只列真实会话（发过消息、可续聊的），占位行不显示。「运行中」按节点快照里各引擎的活跃清单对账，节点重启会让该清单重置。</p></>}

    {tab === "models" && <><FieldError value={settingsError} />
      {ENGINES.map((item) => { const state = obj(pick(engines, item.key)); const bucket = catalogOf(item.key); return <section className="panel" key={item.key}><div className="row" style={{ justifyContent: "space-between" }}><div><h3>{item.label} 认证与模型</h3><p className="muted">{item.key === "codex" ? "Codex 的订阅凭证由平台维护（ChatGPT 主凭证），节点侧只报配没配，没有宿主目录可同步。" : "节点读写容器内的 Claude 登录目录，默认是挂进来的 /root/.claude。物理机家目录未整目录挂载时扫描结果为空。同步成功后若认证模式仍是网关，会话不会使用这份订阅。"}</p></div><div className="row"><span className="badge neutral">认证模式 {pick(state, "mode") || "不可用"}</span><span className={`badge ${pick(state, "ready") ? "ok" : "danger"}`}>{pick(state, "status") || "不可用"}</span></div></div>
        {pick(state, "error") && <p className="resource-warning">{String(pick(state, "error"))}</p>}
        <dl className="node-facts"><div><dt>目录来源</dt><dd>{bucket.source || "还没探过"}</dd></div><div><dt>模型数</dt><dd>{bucket.count ?? "不可用"}</dd></div>{item.key === "claude" && <><div><dt>凭据已配置</dt><dd>{pick(subscription, "configured") === true ? (pick(engine, "mode") === "gateway" ? "已同步，当前未使用" : "是") : pick(engine, "mode") === "gateway" && pick(engine, "ready") ? "网关凭据就绪" : "否"}</dd></div><div><dt>宿主目录</dt><dd>{pick(subscription, "host_store.mounted") === true ? (pick(subscription, "host_store.writable") === true ? "已挂载，可写" : "已挂载，不可写") : "未挂载"}</dd></div><div><dt>订阅类型</dt><dd>{pick(subscription, "subscription_type") || "不可用"}</dd></div><div><dt>过期时间</dt><dd>{time(pick(subscription, "expires_at"))}</dd></div></>}</dl>
        {item.key === "claude" && pick(engine, "mode") === "gateway" && pick(subscription, "configured") === true && <p className="resource-warning">Claude 订阅已同步，但当前认证模式仍是网关。到「设置 → 模型与认证」改成节点订阅认证后才会使用这份凭据。</p>}
        {item.key === "claude" && pick(subscription, "host_store.mounted") === true && pick(subscription, "host_store.writable") !== true && <p className="resource-warning">{String(pick(subscription, "host_store.reason") || "宿主 Claude 登录目录不可写。请把 ~/.claude 读写挂进容器 /root/.claude，不要用 :ro。")}</p>}
        <div className="row" style={{ margin: ".75rem 0" }}><button className="secondary" disabled={busy} onClick={() => void action(() => refreshNodeModelCatalog(token!, nodeId), "模型目录已重新探测")}><IconRefresh />重新探测目录</button>{item.key === "claude" && <><button className="secondary" disabled={busy} onClick={() => void action(() => syncNodeClaudeAuth(token!, nodeId), "已从节点 Claude 登录同步凭据")}>从节点 Claude 登录同步</button><button className="secondary" disabled={busy} onClick={() => void action(() => verifyNodeClaudeAuth(token!, nodeId), "Claude 凭据验证通过")}>验证凭据</button><button className="danger" disabled={busy} onClick={() => void action(() => clearNodeClaudeAuth(token!, nodeId), "Claude 凭据已清除")}>清除凭据</button></>}</div>
        {bucket.error && <p className="resource-warning">{String(bucket.error)}</p>}
        <DataTable headers={["模型", "显示名", "上下文", "默认 effort", "连接诊断"]} empty={`节点未返回 ${item.label} 模型目录`} data={bucket.models.map((model) => { const id = String(model.id || model.name || ""); return { cells: [<code>{id}</code>, model.display_name || model.name || "-", number(model.context_window)?.toLocaleString("zh-CN") || "不可用", model.default_effort || "-", <button className="secondary sm" disabled={busy || !id} onClick={() => void action(async () => { const result = await testNodeModelConnection(token!, nodeId, id); if (!result?.ok) throw new Error(String(result?.detail || result?.code || `${id} 连接测试失败`)); }, `${id} 连接测试通过`)}>测试</button>] }; })} />
      </section>; })}
      <section className="panel"><div className="row" style={{ justifyContent: "space-between" }}><div><h3>Claude 订阅余量</h3><p className="muted">与客户端余量卡同源：节点代查 Claude 官方用量端点，只回已用百分比和重置时间。默认读节点缓存，「刷新余量」才重新代查。</p></div><button className="secondary" disabled={usageLoading} onClick={() => void loadUsage(true)}><IconRefresh />{usageLoading ? "刷新中..." : "刷新余量"}</button></div>
        <FieldError value={usageError} />
        {!usageError && pick(obj(usage), "available") !== true && <p className="muted">{USAGE_REASONS[String(pick(obj(usage), "reason") || "")] || (usageLoading ? "读取中…" : "订阅余量不可用。")}</p>}
        {pick(obj(usage), "available") === true && <><dl className="node-facts"><div><dt>套餐</dt><dd>{pick(obj(usage), "subscriptionType") || "不可用"}</dd></div><div><dt>采集时间</dt><dd>{time(pick(obj(usage), "updatedAt"))}</dd></div></dl>
          <div className="quota-rows"><UsageMeter label="5 小时窗口" window={pick(obj(usage), "fiveHour")} /><UsageMeter label="本周总额" window={pick(obj(usage), "sevenDay")} />{rows(obj(usage), "scoped").map((row, index) => <UsageMeter key={index} label={`本周 · ${pick(row, "modelDisplayName") || "未知模型"}`} window={row} />)}{pick(obj(usage), "extraUsage.isEnabled") === true && <UsageMeter label="额外用量（usage credits）" window={obj(pick(obj(usage), "extraUsage"))} />}</div></>}
      </section></>}

    {tab === "access" && <>
      <form className="panel" onSubmit={(event) => { event.preventDefault(); void action(() => updateNode(token!, nodeId, { name: name.trim(), public_url: publicUrl.trim() }), "节点配置已保存", "node"); }}><h3>节点配置</h3><p className="muted">公开地址是客户端直连节点的地址，填错的表现是「能登录、一发消息就连不上」。节点只在注册时上报一次，之后以这里为准。</p><div className="row"><label>节点名称<input value={name} onChange={(event) => setName(event.target.value)} required /></label><label>公开地址<input value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} /></label></div><div className="row" style={{ marginTop: ".75rem" }}><button disabled={busy || !name.trim()}>保存配置</button></div></form>
      <section className="panel"><h3>配置同步</h3><p className="muted">控制面把平台设置推到节点，节点在下一次心跳回报是否已经应用。</p><dl className="node-facts"><div><dt>同步状态</dt><dd><span className={`badge ${sync.tone}`}>{sync.label}</span></dd></div><div><dt>目标版本</dt><dd>{number(node.desired_config_revision) === null ? "不可用" : `r${number(node.desired_config_revision)}`}</dd></div><div><dt>节点已应用</dt><dd>{number(node.applied_config_revision) === null ? "不可用" : `r${number(node.applied_config_revision)}`}</dd></div><div><dt>应用时间</dt><dd>{time(node.config_applied_at)}</dd></div></dl>{node.config_sync_error ? <p className="resource-warning">{String(node.config_sync_error)}</p> : null}</section>
      <section className="panel danger-zone"><h3>节点凭证</h3><p className="muted">节点凭证只在创建或轮换后显示一次。轮换后旧凭证立即失效。</p><dl className="node-facts"><div><dt>认证状态</dt><dd>{credentialStatus(node)}</dd></div><div><dt>最近心跳</dt><dd>{time(node.last_heartbeat_at)}</dd></div><div><dt>节点创建</dt><dd>{time(node.created_at)}</dd></div></dl><button className="danger" disabled={busy} onClick={() => setRotateOpen(true)}>轮换凭证</button><ConfirmDialog open={rotateOpen} title={`轮换 ${node.name} 的节点凭证？`} body="旧凭证将立即失效。" confirmLabel="确认轮换" danger busy={busy} onConfirm={() => { setRotateOpen(false); void action(async () => { const result = await rotateNodeCredential(token!, nodeId); setCredential(result.credential); }, "节点凭证已轮换", "node"); }} onCancel={() => setRotateOpen(false)} />{credential && <NodeCredentialModal title="节点凭证已轮换" credential={credential} onClose={() => setCredential("")} />}</section>
    </>}
  </div>;
}
