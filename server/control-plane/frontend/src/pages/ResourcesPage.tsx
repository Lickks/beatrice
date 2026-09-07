import { FormEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { createNode, getNodeRuntimeSnapshot, listNodes, type AdminData, type ControlPlaneNode } from "../api";
import { useAuth } from "../auth";
import Modal from "../components/Modal";
import NodeCredentialModal from "../components/NodeCredentialModal";
import { nodeStatus } from "../components/NodeSelect";
import { IconChevron, IconPause, IconPlay, IconPlus, IconRefresh } from "../icons";

const POLL_MS = 5000;
// 节点快照里每个账号有一个引擎桶（awb_node/resources.py）。只读 claude 那个桶的话，
// codex daemon 的 CPU / RSS / 进程在管理端完全不可见，节点总数会系统性少算。
const ENGINES = [
  { key: "claude", label: "Claude" },
  { key: "codex", label: "Codex" },
] as const;
type SortKey = "name" | "cpu" | "memory" | "processes" | "sessions" | "disk" | "daemon" | "activity";
type NodeRow = { node: ControlPlaneNode; snapshot: AdminData; error: string };
type EngineResource = { key: string; label: string; cpu: number | null; memory: number | null; processes: number | null; sessionCount: number | null; sessionsAvailable: boolean; daemon: string; sessions: AdminData[] };
type UserResource = { id: string; name: string; engines: EngineResource[]; cpu: number | null; memory: number | null; processes: number | null; sessionCount: number | null; diskUsed: number | null; diskLimit: number | null; diskPercent: number | null; daemonsRunning: number; activity: string | null; sessions: AdminData[]; workspaces: AdminData[] };

function obj(value: unknown): AdminData { return value && typeof value === "object" && !Array.isArray(value) ? value as AdminData : {}; }
function pick(root: AdminData, ...paths: string[]): any { for (const path of paths) { let value: any = root; for (const part of path.split(".")) value = obj(value)[part]; if (value !== undefined && value !== null) return value; } return undefined; }
function list(root: AdminData, ...paths: string[]): AdminData[] { for (const path of paths) { const value = pick(root, path); if (Array.isArray(value)) return value.map(obj); } return []; }
function number(value: unknown): number | null { if (value === null || value === undefined || value === "") return null; const parsed = Number(value); return Number.isFinite(parsed) ? parsed : null; }
function bytes(value: unknown): string { const parsed = number(value); if (parsed === null) return "不可用"; const units = ["B", "KB", "MB", "GB", "TB"]; let size = Math.max(0, parsed), unit = 0; while (size >= 1024 && unit < 4) { size /= 1024; unit += 1; } return `${size.toFixed(unit > 1 && size < 10 ? 1 : 0)} ${units[unit]}`; }
function percent(value: unknown): string { const parsed = number(value); return parsed === null ? "不可用" : `${parsed.toFixed(parsed >= 10 ? 0 : 1)}%`; }
function count(value: number | null): string { return value === null ? "不可用" : value.toLocaleString("zh-CN"); }
function time(value: unknown): string { if (!value) return "不可用"; const parsed = new Date(String(value)); return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString("zh-CN", { hour12: false }); }
function system(row: NodeRow): AdminData { return obj(pick(row.snapshot, "system", "server.system", "server.system.resource") || row.node.resource || {}); }
function operators(row: NodeRow): AdminData[] { return list(row.snapshot, "operators"); }
function sum(values: (number | null)[]): number | null { const known = values.filter((value): value is number => value !== null); return known.length ? known.reduce((total, value) => total + value, 0) : null; }
function normalizeEngine(raw: AdminData, key: string, label: string): EngineResource {
  const bucket = obj(pick(raw, key));
  return {
    key, label,
    cpu: number(pick(bucket, "cpu_percent")), memory: number(pick(bucket, "rss_bytes")),
    processes: number(pick(bucket, "process_count")),
    // codex app-server 还没接会话级 live-count（快照里 available=false、count=null），
    // 那是协议事实：不可用就报不可用，不要当成 0 混进合计。
    sessionCount: number(pick(bucket, "live_sessions.count")), sessionsAvailable: pick(bucket, "live_sessions.available") === true,
    daemon: pick(bucket, "daemon_pid") != null ? "运行中" : "已停止",
    sessions: list(bucket, "live_sessions.sessions"),
  };
}
function normalizeUser(raw: AdminData, index: number): UserResource {
  const engines = ENGINES.map((engine) => normalizeEngine(raw, engine.key, engine.label));
  const workspaces = list(raw, "disk.workspaces");
  const countable = engines.filter((engine) => engine.sessionsAvailable);
  return {
    id: String(pick(raw, "operator_id", "name") ?? index),
    name: String(pick(raw, "display_name", "name") || `账号 ${index + 1}`),
    engines,
    cpu: sum(engines.map((engine) => engine.cpu)), memory: sum(engines.map((engine) => engine.memory)),
    processes: sum(engines.map((engine) => engine.processes)),
    sessionCount: countable.length ? sum(countable.map((engine) => engine.sessionCount)) : null,
    diskUsed: number(pick(raw, "disk.total_usage_bytes")), diskLimit: number(pick(raw, "disk.quota_bytes")), diskPercent: number(pick(raw, "disk.quota_used_percent")),
    daemonsRunning: engines.filter((engine) => engine.daemon === "运行中").length,
    activity: pick(raw, "last_activity_at") || null,
    sessions: engines.flatMap((engine) => engine.sessions), workspaces,
  };
}
function nodeCounts(row: NodeRow) { const users = operators(row).map(normalizeUser); return { users, sessions: users.reduce((total, item) => total + (item.sessionCount ?? item.sessions.length), 0), processes: users.reduce((total, item) => total + (item.processes ?? 0), 0) }; }
function daemonTone(value: string) { return value === "运行中" ? "ok" : "neutral"; }
function engineSplit(user: UserResource, read: (engine: EngineResource) => number | null, render: (value: number | null) => string): string { return user.engines.map((engine) => `${engine.label} ${render(read(engine))}`).join(" · "); }
function Details({ user }: { user: UserResource }) {
  return <div className="resource-details"><section className="resource-detail-section"><h4>按引擎拆分</h4><div className="table-wrap"><table className="resource-workspace-table"><thead><tr><th>引擎</th><th>daemon</th><th>CPU</th><th>RSS</th><th>进程</th><th>会话</th></tr></thead><tbody>{user.engines.map((engine) => <tr key={engine.key}><td><strong>{engine.label}</strong></td><td><span className={`badge ${daemonTone(engine.daemon)}`}>{engine.daemon}</span></td><td>{percent(engine.cpu)}</td><td>{bytes(engine.memory)}</td><td>{count(engine.processes)}</td><td>{engine.sessionsAvailable ? count(engine.sessionCount ?? engine.sessions.length) : "不可用"}</td></tr>)}</tbody></table></div></section><section className="resource-detail-section resource-workspaces"><h4>工作区磁盘占用</h4>{user.workspaces.length ? <div className="table-wrap resource-workspace-table-wrap"><table className="resource-workspace-table"><thead><tr><th>工作区</th><th>路径</th><th>磁盘占用</th></tr></thead><tbody>{user.workspaces.map((item, index) => <tr key={String(pick(item, "id", "path") ?? index)}><td><strong>{pick(item, "name") || `工作区 ${index + 1}`}</strong></td><td className="resource-workspace-path" title={String(pick(item, "path") || "")}>{pick(item, "path") || "不可用"}</td><td>{bytes(pick(item, "usage_bytes"))}</td></tr>)}</tbody></table></div> : <div className="resource-detail-empty">当前没有工作区</div>}</section><section className="resource-detail-section"><h4>活动会话</h4>{user.sessions.length ? <div className="resource-detail-list">{user.sessions.map((item, index) => { const id = String(pick(item, "sessionId", "id") || `Session ${index + 1}`); return <div className="resource-detail-item" key={id}><strong>{id}</strong><span>{[pick(item, "model"), pick(item, "cwd"), pick(item, "lastEventAt", "startedAt") && time(pick(item, "lastEventAt", "startedAt"))].filter(Boolean).join(" · ") || "无更多信息"}</span></div>; })}</div> : <div className="resource-detail-empty">当前没有活动 Session</div>}</section></div>;
}

export default function ResourcesPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<NodeRow[]>([]); const [error, setError] = useState(""); const [loading, setLoading] = useState(false); const [paused, setPaused] = useState(false); const [updated, setUpdated] = useState<Date | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set()); const [sort, setSort] = useState<{ key: SortKey; direction: "asc" | "desc" }>({ key: "cpu", direction: "desc" });
  const [createOpen, setCreateOpen] = useState(false); const [createBusy, setCreateBusy] = useState(false); const [name, setName] = useState(""); const [publicUrl, setPublicUrl] = useState(""); const [credential, setCredential] = useState("");
  const inFlight = useRef(false);
  const load = useCallback(async (refresh = false) => { if (!token || inFlight.current) return; inFlight.current = true; setLoading(true); try { const nodes = await listNodes(token); const values = await Promise.all(nodes.map(async (node): Promise<NodeRow> => { try { return { node, snapshot: await getNodeRuntimeSnapshot(token, node.id, refresh), error: "" }; } catch (reason) { return { node, snapshot: {}, error: reason instanceof Error ? reason.message : String(reason) }; } })); setRows(values); setError(""); setUpdated(new Date()); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setLoading(false); inFlight.current = false; } }, [token]);
  useEffect(() => { void load(true); if (paused) return; const id = window.setInterval(() => { if (!document.hidden) void load(); }, POLL_MS); return () => window.clearInterval(id); }, [load, paused]);
  const onCreate = async (event: FormEvent) => { event.preventDefault(); if (!token) return; setCreateBusy(true); setError(""); try { const result = await createNode(token, { name: name.trim(), public_url: publicUrl.trim() }); setName(""); setPublicUrl(""); setCreateOpen(false); setCredential(result.credential); await load(true); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setCreateBusy(false); } };
  const totals = useMemo(() => rows.reduce((sum, row) => { const counts = nodeCounts(row); const host = system(row); return { online: sum.online + (nodeStatus(row.node).tone === "ok" ? 1 : 0), users: sum.users + counts.users.length, sessions: sum.sessions + counts.sessions, processes: sum.processes + counts.processes, memoryUsed: sum.memoryUsed + (number(pick(host, "memory.used_bytes", "memory_used_bytes")) || 0), memoryTotal: sum.memoryTotal + (number(pick(host, "memory.total_bytes", "memory_total_bytes")) || 0) }; }, { online: 0, users: 0, sessions: 0, processes: 0, memoryUsed: 0, memoryTotal: 0 }), [rows]);
  const changeSort = (key: SortKey) => setSort((current) => ({ key, direction: current.key === key && current.direction === "desc" ? "asc" : "desc" }));
  const sortButton = (label: string, key: SortKey) => <button className="resource-sort" onClick={() => changeSort(key)}>{label}<span>{sort.key === key ? (sort.direction === "asc" ? "↑" : "↓") : ""}</span></button>;
  const sorted = (users: UserResource[]) => [...users].sort((a, b) => { const value = (row: UserResource): string | number => sort.key === "name" ? row.name.toLocaleLowerCase() : sort.key === "cpu" ? row.cpu ?? -1 : sort.key === "memory" ? row.memory ?? -1 : sort.key === "processes" ? row.processes ?? -1 : sort.key === "sessions" ? row.sessionCount ?? row.sessions.length : sort.key === "disk" ? row.diskUsed ?? row.diskPercent ?? -1 : sort.key === "daemon" ? row.daemonsRunning : row.activity ? new Date(row.activity).getTime() || 0 : 0; const left = value(a), right = value(b); const compared = typeof left === "string" ? left.localeCompare(String(right), "zh-CN") : Number(left) - Number(right); return sort.direction === "asc" ? compared : -compared; });
  const toggle = (key: string) => setExpanded((current) => { const next = new Set(current); next.has(key) ? next.delete(key) : next.add(key); return next; });

  return <div><div className="page-head resource-page-head"><div><h1 className="page-title">资源</h1><p className="page-desc">统一管理执行节点并查看节点和账号资源，自动每 5 秒更新。</p></div><div className="resource-toolbar"><span className="resource-update-state">{paused ? "已暂停" : loading ? "更新中" : "自动更新"}{updated ? ` · ${updated.toLocaleTimeString("zh-CN", { hour12: false })}` : ""}</span><button type="button" onClick={() => setCreateOpen(true)}><IconPlus />新建节点</button><button className="icon-btn" title={paused ? "继续自动更新" : "暂停自动更新"} onClick={() => setPaused((value) => !value)}>{paused ? <IconPlay /> : <IconPause />}</button><button className="icon-btn" title="立即采集" disabled={loading} onClick={() => void load(true)}><IconRefresh /></button></div></div>
    {error && <p className="err">资源更新失败：{error}</p>}{rows.some((row) => row.error || nodeStatus(row.node).tone !== "ok") && <p className="resource-warning">部分节点离线、降级或采集失败；具体状态和错误显示在对应节点。</p>}
    <div className="resource-metrics">{[["在线节点", `${totals.online} / ${rows.length}`], ["分配账号", String(totals.users)], ["活动会话", String(totals.sessions)], ["Agent 进程", String(totals.processes)], ["总内存", totals.memoryTotal ? `${bytes(totals.memoryUsed)} / ${bytes(totals.memoryTotal)}` : "不可用"]].map(([label, value]) => <div className="resource-metric" key={label}><div className="resource-metric-head"><span>{label}</span><strong>{value}</strong></div></div>)}</div>
    {rows.map((row) => { const status = nodeStatus(row.node); const host = system(row); const counts = nodeCounts(row); const cpu = pick(host, "cpu.usage_percent", "cpu_percent"), memoryUsed = pick(host, "memory.used_bytes", "memory_used_bytes"), memoryTotal = pick(host, "memory.total_bytes", "memory_total_bytes"), diskUsed = pick(host, "disk.used_bytes", "disk_used_bytes"), diskTotal = pick(host, "disk.total_bytes", "disk_total_bytes"); return <section key={row.node.id}><div className="resource-section-head"><div><h2><Link className="link" to={`/nodes/${encodeURIComponent(row.node.id)}`}>{row.node.name}</Link></h2><span>{row.node.id} · {counts.users.length} 个账号 · 快照 {time(pick(row.snapshot, "cached_at", "collected_at") || row.node.resource?.collected_at)}</span></div><Link className="link" to={`/nodes/${encodeURIComponent(row.node.id)}`}>进入详情</Link></div>{row.error && <p className="err">采集失败：{row.error}</p>}<div className="table-wrap"><table><thead><tr><th>状态</th><th>地址</th><th>CPU</th><th>内存</th><th>磁盘</th><th>会话</th><th>进程</th><th>最后心跳</th></tr></thead><tbody><tr><td><span className={`badge ${status.tone}`}>{status.label}</span></td><td className="mono muted">{row.node.public_url || "不可用"}</td><td>{percent(cpu)}</td><td>{memoryUsed != null && memoryTotal != null ? `${bytes(memoryUsed)} / ${bytes(memoryTotal)}` : percent(pick(host, "memory.usage_percent", "memory_percent"))}</td><td>{diskUsed != null && diskTotal != null ? `${bytes(diskUsed)} / ${bytes(diskTotal)}` : percent(pick(host, "disk.usage_percent", "disk_percent"))}</td><td>{counts.sessions}</td><td>{counts.processes}</td><td>{time(row.node.last_heartbeat_at)}</td></tr></tbody></table></div><div className="table-wrap resource-table-wrap"><table className="resource-table"><thead><tr><th>{sortButton("账号", "name")}</th><th>{sortButton("CPU", "cpu")}</th><th>{sortButton("RSS", "memory")}</th><th>{sortButton("进程", "processes")}</th><th>{sortButton("会话", "sessions")}</th><th>{sortButton("磁盘 / 配额", "disk")}</th><th>{sortButton("daemon", "daemon")}</th><th>{sortButton("最近活动", "activity")}</th></tr></thead><tbody>{sorted(counts.users).flatMap((user): ReactNode[] => { const key = `${row.node.id}:${user.id}`, open = expanded.has(key); const disk = user.diskUsed === null ? percent(user.diskPercent) : `${bytes(user.diskUsed)}${user.diskLimit !== null && user.diskLimit > 0 ? ` / ${bytes(user.diskLimit)}` : " / 不限"}`; return [<tr key={key} className={open ? "resource-row-open" : undefined}><td><Link className="link" to={`/operators/${encodeURIComponent(user.id)}`}><strong>{user.name}</strong></Link><span className="resource-sub">{user.id}</span></td><td title={engineSplit(user, (engine) => engine.cpu, percent)}>{percent(user.cpu)}</td><td title={engineSplit(user, (engine) => engine.memory, bytes)}>{bytes(user.memory)}</td><td title={engineSplit(user, (engine) => engine.processes, count)}>{count(user.processes)}</td><td>{user.sessionCount === null ? "不可用" : count(user.sessionCount)}</td><td><div>{disk}</div><button className="resource-workspace-toggle" aria-expanded={open} onClick={() => toggle(key)}>{open ? "收起明细" : `查看 ${user.workspaces.length} 个工作区`}<IconChevron className={open ? "open" : undefined} /></button></td><td>{user.engines.map((engine) => <span className={`badge ${daemonTone(engine.daemon)}`} key={engine.key} title={`${engine.label} daemon ${engine.daemon}`}>{engine.label} {engine.daemon}</span>)}</td><td>{time(user.activity)}</td></tr>, ...(open ? [<tr className="resource-detail-row" key={`${key}:detail`}><td colSpan={8}><Details user={user} /></td></tr>] : [])]; })}{!counts.users.length && <tr><td colSpan={8}><div className="empty">该节点快照中暂无账号资源数据</div></td></tr>}</tbody></table></div></section>; })}
    {!rows.length && !loading && <div className="empty">尚未注册 Execution Node</div>}
    <Modal open={createOpen} title="新建节点" onClose={() => setCreateOpen(false)} footer={<><button type="button" className="secondary" onClick={() => setCreateOpen(false)} disabled={createBusy}>取消</button><button type="submit" form="create-node-form" disabled={createBusy || !name.trim() || !publicUrl.trim()}>{createBusy ? "创建中…" : "创建节点"}</button></>}><form id="create-node-form" onSubmit={onCreate}><div className="form-section"><div className="row"><label>节点名称<input autoFocus value={name} onChange={(event) => setName(event.target.value)} required autoComplete="off" /></label><label>公开地址<input value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} required placeholder="https://node.example.com" /></label></div></div></form></Modal>
    {credential && <NodeCredentialModal title="节点创建成功" credential={credential} onClose={() => setCredential("")} />}
  </div>;
}
