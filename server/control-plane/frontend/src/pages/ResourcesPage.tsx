import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  approveNodeRegistration, checkEngineUpdates, createNode, getEngineNodeVersions, getNodeRuntimeSnapshot, listNodeRegistrations, listNodes,
  refuseNodeRegistration, type AdminData, type ControlPlaneNode, type NodeRegistration,
} from "../api";
import { useAuth } from "../auth";
import Modal from "../components/Modal";
import NodeCredentialModal from "../components/NodeCredentialModal";
import { bytes, dotTone, list, normalizeUser, number, obj, pick, time } from "../components/nodeResources";
import { nodeStatus } from "../components/NodeSelect";
import { EmptyState, ErrorBar, Meter, PageBody, PageHeader, StatusDot } from "../components/ui";
import { IconPause, IconPlay, IconPlus, IconRefresh } from "../icons";
import "../styles/nodes.css";

// C5（冻结决策）：自动刷新只读 CP 已接收的心跳快照（≤30 秒陈旧 + stale 标识），
// 不产生任何节点 probe；手动「立即采集」才直打节点完整 probe。心跳 15 秒一轮，
// 自动刷新按 60 秒读一次快照足够，visibility 隐藏时干脆停掉。
const POLL_MS = 60000;
type NodeRow = { node: ControlPlaneNode; snapshot: AdminData; error: string };
type Versions = Record<string, { claude?: string | null; codex?: string | null; error?: string }>;

function system(row: NodeRow): AdminData { return obj(pick(row.snapshot, "system", "server.system", "server.system.resource") || row.node.resource || {}); }
function nodeCounts(row: NodeRow) { const users = list(row.snapshot, "operators").map(normalizeUser); return { users: users.length, sessions: users.reduce((total, item) => total + (item.sessionCount ?? item.sessions.length), 0), processes: users.reduce((total, item) => total + (item.processes ?? 0), 0) }; }
/** 快照是不是旧过线：CP 侧已标 stale，这里只兜一层（cached_at 老于 30s 也算）。 */
function snapshotStale(row: NodeRow): boolean {
  if (pick(row.snapshot, "stale") === true) return true;
  const collected = pick(row.snapshot, "cached_at", "collected_at");
  const parsed = collected ? new Date(String(collected)).getTime() : NaN;
  return Number.isNaN(parsed) || Date.now() - parsed > 30000;
}
type Usage = { value: number | null; title: string };
/** 已用 / 总量算百分比；没有字节数时回落到 usage_percent 字段。 */
function ratio(host: AdminData, resource: "memory" | "disk"): Usage {
  const used = number(pick(host, `${resource}.used_bytes`, `${resource}_used_bytes`)), total = number(pick(host, `${resource}.total_bytes`, `${resource}_total_bytes`));
  if (used !== null && total) return { value: (used / total) * 100, title: `${bytes(used)} / ${bytes(total)}` };
  return { value: number(pick(host, `${resource}.usage_percent`, `${resource}_percent`)), title: "" };
}
function UsageMeter({ info }: { info: Usage }) {
  return info.value === null ? <span className="c">不可用</span> : <span title={info.title || undefined}><Meter value={info.value} /></span>;
}

export default function ResourcesPage() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const [rows, setRows] = useState<NodeRow[]>([]); const [error, setError] = useState(""); const [loading, setLoading] = useState(false); const [paused, setPaused] = useState(false); const [updated, setUpdated] = useState<Date | null>(null);
  const [createOpen, setCreateOpen] = useState(false); const [createBusy, setCreateBusy] = useState(false); const [name, setName] = useState(""); const [publicUrl, setPublicUrl] = useState(""); const [credential, setCredential] = useState("");
  const [registrations, setRegistrations] = useState<NodeRegistration[]>([]); const [registrationBusy, setRegistrationBusy] = useState(""); const [registrationNames, setRegistrationNames] = useState<Record<string, string>>({});
  const [menu, setMenu] = useState<{ id: string; top: number; right: number } | null>(null);
  const inFlight = useRef(false);
  // 引擎列只标「可更新」：最新版本与各节点实测版本，检查失败就不标，更新入口在「升级与引擎」。
  const [latest, setLatest] = useState<Record<string, string>>({}); const [versions, setVersions] = useState<Versions>({});
  const loadVersions = useCallback(async () => {
    if (!token) return;
    const [checked, installed] = await Promise.allSettled([checkEngineUpdates(token), getEngineNodeVersions(token)]);
    if (checked.status === "fulfilled") setLatest(checked.value.versions);
    if (installed.status === "fulfilled") setVersions(installed.value.nodes);
  }, [token]);
  // load(refresh)：只有手动「立即采集」与首帧传 true（直打节点完整 probe）；自动
  // 轮询帧不传——CP 侧读心跳快照，60s 自动刷新 node probe 为 0 是冻结判据。
  const load = useCallback(async (refresh = false) => {
    if (!token || inFlight.current) return;
    inFlight.current = true; setLoading(true);
    try {
      const nodes = await listNodes(token);
      const values = await Promise.all(nodes.map(async (node): Promise<NodeRow> => { try { return { node, snapshot: await getNodeRuntimeSnapshot(token, node.id, refresh || undefined), error: "" }; } catch (reason) { return { node, snapshot: {}, error: reason instanceof Error ? reason.message : String(reason) }; } }));
      setRows(values); setRegistrations(await listNodeRegistrations(token)); setError(""); setUpdated(new Date());
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setLoading(false); inFlight.current = false; }
  }, [token]);
  useEffect(() => { void loadVersions(); }, [loadVersions]);
  useEffect(() => { void load(true); if (paused) return; const id = window.setInterval(() => { if (!document.hidden) void load(); }, POLL_MS); return () => window.clearInterval(id); }, [load, paused]);
  // visibility 门控（冻结决策）：回到前台时快照多半已过 30s 陈旧线，补读一次，不等下一个 60s tick。
  useEffect(() => {
    if (paused) return;
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [load, paused]);
  const onCreate = async (event: FormEvent) => { event.preventDefault(); if (!token) return; setCreateBusy(true); setError(""); try { const result = await createNode(token, { name: name.trim(), public_url: publicUrl.trim() }); setName(""); setPublicUrl(""); setCreateOpen(false); setCredential(result.credential); await load(true); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setCreateBusy(false); } };
  const onRegistration = async (entry: NodeRegistration, approve: boolean) => { if (!token) return; setRegistrationBusy(entry.node_id); setError(""); try { if (approve) await approveNodeRegistration(token, entry.node_id, (registrationNames[entry.node_id] ?? entry.name).trim() || entry.name); else await refuseNodeRegistration(token, entry.node_id); await load(true); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setRegistrationBusy(""); } };
  const registrationName = (entry: NodeRegistration) => registrationNames[entry.node_id] ?? entry.name;
  const totals = useMemo(() => rows.reduce((acc, row) => { const counts = nodeCounts(row); const host = system(row); return { online: acc.online + (nodeStatus(row.node).tone === "ok" ? 1 : 0), users: acc.users + counts.users, sessions: acc.sessions + counts.sessions, processes: acc.processes + counts.processes, memoryUsed: acc.memoryUsed + (number(pick(host, "memory.used_bytes", "memory_used_bytes")) || 0), memoryTotal: acc.memoryTotal + (number(pick(host, "memory.total_bytes", "memory_total_bytes")) || 0) }; }, { online: 0, users: 0, sessions: 0, processes: 0, memoryUsed: 0, memoryTotal: 0 }), [rows]);
  const detail = (id: string, tab = "") => `/nodes/${encodeURIComponent(id)}${tab ? `?tab=${tab}` : ""}`;
  const engineCell = (nodeId: string, engine: "claude" | "codex", label: string) => {
    const installed = versions[nodeId]?.[engine];
    const stale = !!installed && !!latest[engine] && installed !== latest[engine];
    return <span>{label} {installed || "—"}{stale && <span className="nd-upd"> 可更新</span>}</span>;
  };
  const cols = ["节点", "状态", "CPU", "内存", "磁盘", "账号", "会话", "最后心跳", "引擎版本", ""];
  const summary = `在线 ${totals.online} / ${rows.length} · 账号 ${totals.users} · 活动会话 ${totals.sessions} · Agent 进程 ${totals.processes} · 总内存 ${totals.memoryTotal ? `${bytes(totals.memoryUsed)} / ${bytes(totals.memoryTotal)}` : "不可用"}`;

  return <>
    <PageHeader title="节点" count={rows.length || undefined} desc={rows.length ? summary : undefined} actions={<>
      <span className="resource-update-state">{paused ? "已暂停" : loading ? "更新中" : "自动更新"}{updated ? ` · ${updated.toLocaleTimeString("zh-CN", { hour12: false })}` : ""}</span>
      <button type="button" className="icon-btn" title={paused ? "继续自动更新" : "暂停自动更新"} onClick={() => setPaused((value) => !value)}>{paused ? <IconPlay /> : <IconPause />}</button>
      <button type="button" className="icon-btn" title="立即采集" disabled={loading} onClick={() => { void load(true); void loadVersions(); }}><IconRefresh /></button>
      <button type="button" onClick={() => setCreateOpen(true)}><IconPlus />新建节点</button>
    </>} />
    <PageBody>
      {error && <ErrorBar onRetry={() => { void load(true); void loadVersions(); }}>资源更新失败：{error}</ErrorBar>}
      {registrations.map((entry) => <div className="card nd-banner" key={entry.node_id}>
        <div className="nd-main">
          <StatusDot tone="warn" />
          <input value={registrationName(entry)} onChange={(event) => setRegistrationNames((current) => ({ ...current, [entry.node_id]: event.target.value }))} aria-label="节点名称" />
          <span className="nd-meta mono">{entry.node_id} · {entry.public_url || "无地址"} · {entry.source_ip || "来源不可用"} · 首次报到 {time(entry.first_seen_at)} · 报到 {entry.attempts} 次</span>
          {entry.reason === "credential_mismatch" && <span className="badge warn">凭证与现有记录不符</span>}
        </div>
        <div className="nd-acts">
          <button type="button" className="quiet" disabled={registrationBusy === entry.node_id} onClick={() => void onRegistration(entry, false)}>拒绝</button>
          <button type="button" disabled={registrationBusy === entry.node_id} onClick={() => void onRegistration(entry, true)}>{registrationBusy === entry.node_id ? "处理中…" : "批准"}</button>
        </div>
      </div>)}
      {rows.length > 0 && <div className="card grid nd-grid">
        <div className="gr th">{cols.map((col, index) => <span key={index} className={index === 5 || index === 6 ? "r" : undefined}>{col}</span>)}</div>
        {rows.map((row) => {
          const status = nodeStatus(row.node); const host = system(row); const counts = nodeCounts(row); const stale = snapshotStale(row);
          return <div key={row.node.id} className={`gr clickable${status.tone === "ok" ? "" : " off"}`} onClick={() => navigate(detail(row.node.id))}>
            <div className="name"><div className="t"><b><Link to={detail(row.node.id)} onClick={(event) => event.stopPropagation()}>{row.node.name}</Link></b><span className="mono">{row.node.public_url || "不可用"}</span></div></div>
            <div className="c two"><StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot>{stale && <div className="nd-sub" title="超过 30 秒没更新，点「立即采集」重新拉取">快照已过期</div>}{row.error && <div className="nd-sub nd-err" title={row.error}>采集失败：{row.error.slice(0, 40)}</div>}</div>
            <UsageMeter info={{ value: number(pick(host, "cpu.usage_percent", "cpu_percent")), title: "" }} />
            <UsageMeter info={ratio(host, "memory")} />
            <UsageMeter info={ratio(host, "disk")} />
            <span className="c num r">{counts.users}</span>
            <span className="c num r">{counts.sessions}</span>
            <span className="c">{time(row.node.last_heartbeat_at)}</span>
            <span className="c two">{engineCell(row.node.id, "claude", "Claude")}<br />{engineCell(row.node.id, "codex", "Codex")}</span>
            <div onClick={(event) => event.stopPropagation()}>
              <button type="button" className={`more${menu?.id === row.node.id ? " open" : ""}`} aria-label={`${row.node.name} 的更多操作`} onClick={(event) => { const box = event.currentTarget.getBoundingClientRect(); setMenu(menu?.id === row.node.id ? null : { id: row.node.id, top: box.bottom + 4, right: window.innerWidth - box.right }); }}>
                <svg className="ic" viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="19" cy="12" r="1.2" /></svg>
              </button>
            </div>
          </div>;
        })}
      </div>}
      {!rows.length && <div className="card"><EmptyState loading={loading}>尚未注册 Execution Node</EmptyState></div>}
      {rows.some((row) => row.error || nodeStatus(row.node).tone !== "ok") && <p className="nd-sub">部分节点离线或采集失败，见上表对应节点。</p>}
    </PageBody>
    {menu && <><div className="nd-menu-mask" onClick={() => setMenu(null)} /><div className="nd-menu" style={{ top: menu.top, right: menu.right }} onClick={() => setMenu(null)}><Link to={detail(menu.id)}>查看详情</Link><Link to={detail(menu.id, "sessions")}>会话</Link><Link to={detail(menu.id, "auth")}>认证与模型</Link><Link to={detail(menu.id, "config")}>节点配置</Link></div></>}
    <Modal open={createOpen} title="新建节点" onClose={() => setCreateOpen(false)} footer={<><button type="button" className="secondary" onClick={() => setCreateOpen(false)} disabled={createBusy}>取消</button><button type="submit" form="create-node-form" disabled={createBusy || !name.trim() || !publicUrl.trim()}>{createBusy ? "创建中…" : "创建节点"}</button></>}><form id="create-node-form" onSubmit={onCreate}><div className="form-section"><div className="row"><label>节点名称<input autoFocus value={name} onChange={(event) => setName(event.target.value)} required autoComplete="off" /></label><label>公开地址<input value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} required placeholder="https://node.example.com" /></label></div></div></form></Modal>
    {credential && <NodeCredentialModal title="节点创建成功" credential={credential} onClose={() => setCredential("")} />}
  </>;
}
