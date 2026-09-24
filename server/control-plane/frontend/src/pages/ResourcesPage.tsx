import { FormEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  approveNodeRegistration, checkEngineUpdates, createNode, getEngineNodeVersions, getEngineUpdateStatus, getNodeRuntimeSnapshot, listNodeRegistrations, listNodes,
  rollbackEngineUpdates, startEngineUpdates, refuseNodeRegistration, type AdminData, type ControlPlaneNode, type EngineUpdateState, type NodeRegistration,
} from "../api";
import { useAuth } from "../auth";
import Modal from "../components/Modal";
import NodeCredentialModal from "../components/NodeCredentialModal";
import {
  ENGINES, OperatorResourceDetails, bytes, count, daemonTone, diskText, engineSplit, list, normalizeUser,
  number, obj, percent, pick, sum, time, type UserResource,
} from "../components/nodeResources";
import { nodeStatus } from "../components/NodeSelect";
import { IconChevron, IconPause, IconPlay, IconPlus, IconRefresh } from "../icons";

// C5（冻结决策）：自动刷新只读 CP 已接收的心跳快照（≤30 秒陈旧 + stale 标识），
// 不产生任何节点 probe；手动「立即采集」才直打节点完整 probe。心跳 15 秒一轮，
// 自动刷新按 60 秒读一次快照足够，visibility 隐藏时干脆停掉。
const POLL_MS = 60000;
type SortKey = "name" | "cpu" | "memory" | "processes" | "sessions" | "disk" | "daemon" | "activity";
type NodeRow = { node: ControlPlaneNode; snapshot: AdminData; error: string };

function system(row: NodeRow): AdminData { return obj(pick(row.snapshot, "system", "server.system", "server.system.resource") || row.node.resource || {}); }
function operators(row: NodeRow): AdminData[] { return list(row.snapshot, "operators"); }
function nodeCounts(row: NodeRow) { const users = operators(row).map(normalizeUser); return { users, sessions: users.reduce((total, item) => total + (item.sessionCount ?? item.sessions.length), 0), processes: users.reduce((total, item) => total + (item.processes ?? 0), 0) }; }
/** 快照是不是旧过线：CP 侧已标 stale，这里只兜一层（cached_at 老于 30s 也算）。 */
function snapshotStale(row: NodeRow): boolean {
  if (pick(row.snapshot, "stale") === true) return true;
  const collected = pick(row.snapshot, "cached_at", "collected_at");
  const parsed = collected ? new Date(String(collected)).getTime() : NaN;
  return Number.isNaN(parsed) || Date.now() - parsed > 30000;
}

function engineUpdateLabel(state?: string): string {
  const labels: Record<string, string> = {
    pending: "等待更新",
    downloading: "下载中",
    verifying: "校验中",
    takeover: "正在接管",
    applied: "已接管",
    installed_pending_daemon: "等待接管",
    failed: "更新失败",
    offline: "离线，等待上线",
    rolled_back: "已回滚",
  };
  return labels[state || ""] || "尚未下发";
}

// 这些状态表示这一轮更新已结束，节点结果直接显示实测版本；其余状态显示更新进度。
// 节点也可能经心跳自行装好目标版本而控制面记录没跟上，实测已是目标版本时同样按结束算。
const ENGINE_SETTLED = new Set(["applied", "rolled_back"]);

export default function ResourcesPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<NodeRow[]>([]); const [error, setError] = useState(""); const [loading, setLoading] = useState(false); const [paused, setPaused] = useState(false); const [updated, setUpdated] = useState<Date | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set()); const [sort, setSort] = useState<{ key: SortKey; direction: "asc" | "desc" }>({ key: "cpu", direction: "desc" });
  const [createOpen, setCreateOpen] = useState(false); const [createBusy, setCreateBusy] = useState(false); const [name, setName] = useState(""); const [publicUrl, setPublicUrl] = useState(""); const [credential, setCredential] = useState("");
  const [registrations, setRegistrations] = useState<NodeRegistration[]>([]); const [registrationBusy, setRegistrationBusy] = useState(""); const [registrationNames, setRegistrationNames] = useState<Record<string, string>>({});
  const inFlight = useRef(false);
  const [engineUpdate, setEngineUpdate] = useState<EngineUpdateState | null>(null); const [engineBusy, setEngineBusy] = useState("");
  const loadEngineUpdate = useCallback(async () => { if (!token) return; try { setEngineUpdate(await getEngineUpdateStatus(token)); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } }, [token]);
  const [latest, setLatest] = useState<Record<string, string>>({}); const [nodeVersions, setNodeVersions] = useState<Record<string, { claude?: string | null; codex?: string | null; error?: string }>>({});
  const onEngineCheck = useCallback(async () => { if (!token) return; setEngineBusy("check"); try { const [checked, installed] = await Promise.allSettled([checkEngineUpdates(token), getEngineNodeVersions(token)]); if (checked.status === "fulfilled") setLatest(checked.value.versions); if (installed.status === "fulfilled") setNodeVersions(installed.value.nodes); const failed = [checked, installed].find((item): item is PromiseRejectedResult => item.status === "rejected"); if (failed) setError(failed.reason instanceof Error ? failed.reason.message : String(failed.reason)); } finally { setEngineBusy(""); } }, [token]);
  // 最新版本只放页面里：存进 engine.update 的 targets 会经心跳让节点自动开始更新。
  useEffect(() => { void onEngineCheck(); }, [onEngineCheck]);
  // 一轮更新刚跑完时重新读各节点实测版本，不然页面还停在进页时的旧版本。
  const updating = Object.values(engineUpdate?.nodes || {}).some((values) => Object.values(values || {}).some((item) => !!item?.state && !["applied", "rolled_back", "failed", "offline"].includes(item.state)));
  const wasUpdating = useRef(false);
  useEffect(() => { if (wasUpdating.current && !updating && token) void getEngineNodeVersions(token).then((result) => setNodeVersions(result.nodes), () => undefined); wasUpdating.current = updating; }, [updating, token]);
  const nodeName = (nodeId: string) => rows.find((row) => row.node.id === nodeId)?.node.name || nodeId;
  const outdated = Object.entries(nodeVersions).flatMap(([nodeId, versions]) => (["claude", "codex"] as const).filter((engine) => latest[engine] && versions[engine] !== latest[engine]).map((engine) => `${nodeName(nodeId)} 的 ${engine === "claude" ? "Claude Code" : "Codex"}`));
  const upToDate = !!latest.claude && !!latest.codex && Object.keys(nodeVersions).length > 0 && outdated.length === 0;
  const onEngineStart = async () => { if (!token) return; if (!window.confirm(`${outdated.length ? `将更新：${outdated.join("、")}。` : "所有节点将更新 Claude Code 和 Codex。"}对应引擎正在跑的任务会中断。继续吗？`)) return; setEngineBusy("start"); try { setEngineUpdate(await startEngineUpdates(token)); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setEngineBusy(""); } };
  const onEngineRollback = async (engine: "claude" | "codex") => { if (!token) return; setEngineBusy(`rollback:${engine}`); try { setEngineUpdate(await rollbackEngineUpdates(token, engine)); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setEngineBusy(""); } };
  useEffect(() => { void loadEngineUpdate(); if (paused) return; const id = window.setInterval(() => { if (!document.hidden) void loadEngineUpdate(); }, 5000); return () => window.clearInterval(id); }, [loadEngineUpdate, paused]);
  // load(refresh)：只有手动「立即采集」与首帧传 true（直打节点完整 probe）；自动
  // 轮询帧不传——CP 侧读心跳快照，60s 自动刷新 node probe 为 0 是冻结判据。
  const load = useCallback(async (refresh = false) => { if (!token || inFlight.current) return; inFlight.current = true; setLoading(true); try { const nodes = await listNodes(token); const values = await Promise.all(nodes.map(async (node): Promise<NodeRow> => { try { return { node, snapshot: await getNodeRuntimeSnapshot(token, node.id, refresh || undefined), error: "" }; } catch (reason) { return { node, snapshot: {}, error: reason instanceof Error ? reason.message : String(reason) }; } })); setRows(values); setRegistrations(await listNodeRegistrations(token)); setError(""); setUpdated(new Date()); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setLoading(false); inFlight.current = false; } }, [token]);
  useEffect(() => { void load(true); if (paused) return; const id = window.setInterval(() => { if (!document.hidden) void load(); }, POLL_MS); return () => window.clearInterval(id); }, [load, paused]);
  // visibility 门控（冻结决策）：回到前台时快照多半已过 30s 陈旧线，补读一次，
  // 不等下一个 60s tick。
  useEffect(() => {
    if (paused) return;
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [load, paused]);
  const onCreate = async (event: FormEvent) => { event.preventDefault(); if (!token) return; setCreateBusy(true); setError(""); try { const result = await createNode(token, { name: name.trim(), public_url: publicUrl.trim() }); setName(""); setPublicUrl(""); setCreateOpen(false); setCredential(result.credential); await load(true); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setCreateBusy(false); } };
  const onRegistration = async (entry: NodeRegistration, approve: boolean) => { if (!token) return; setRegistrationBusy(entry.node_id); setError(""); try { if (approve) await approveNodeRegistration(token, entry.node_id, (registrationNames[entry.node_id] ?? entry.name).trim() || entry.name); else await refuseNodeRegistration(token, entry.node_id); await load(true); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setRegistrationBusy(""); } };
  const registrationName = (entry: NodeRegistration) => registrationNames[entry.node_id] ?? entry.name;
  const totals = useMemo(() => rows.reduce((sum, row) => { const counts = nodeCounts(row); const host = system(row); return { online: sum.online + (nodeStatus(row.node).tone === "ok" ? 1 : 0), users: sum.users + counts.users.length, sessions: sum.sessions + counts.sessions, processes: sum.processes + counts.processes, memoryUsed: sum.memoryUsed + (number(pick(host, "memory.used_bytes", "memory_used_bytes")) || 0), memoryTotal: sum.memoryTotal + (number(pick(host, "memory.total_bytes", "memory_total_bytes")) || 0) }; }, { online: 0, users: 0, sessions: 0, processes: 0, memoryUsed: 0, memoryTotal: 0 }), [rows]);
  const changeSort = (key: SortKey) => setSort((current) => ({ key, direction: current.key === key && current.direction === "desc" ? "asc" : "desc" }));
  const sortButton = (label: string, key: SortKey) => <button className="resource-sort" onClick={() => changeSort(key)}>{label}<span>{sort.key === key ? (sort.direction === "asc" ? "↑" : "↓") : ""}</span></button>;
  const sorted = (users: UserResource[]) => [...users].sort((a, b) => { const value = (row: UserResource): string | number => sort.key === "name" ? row.name.toLocaleLowerCase() : sort.key === "cpu" ? row.cpu ?? -1 : sort.key === "memory" ? row.memory ?? -1 : sort.key === "processes" ? row.processes ?? -1 : sort.key === "sessions" ? row.sessionCount ?? row.sessions.length : sort.key === "disk" ? row.diskUsed ?? row.diskPercent ?? -1 : sort.key === "daemon" ? row.daemonsRunning : row.activity ? new Date(row.activity).getTime() || 0 : 0; const left = value(a), right = value(b); const compared = typeof left === "string" ? left.localeCompare(String(right), "zh-CN") : Number(left) - Number(right); return sort.direction === "asc" ? compared : -compared; });
  const toggle = (key: string) => setExpanded((current) => { const next = new Set(current); next.has(key) ? next.delete(key) : next.add(key); return next; });

  return <div><div className="page-head resource-page-head"><div><h1 className="page-title">资源</h1></div><div className="resource-toolbar"><span className="resource-update-state">{paused ? "已暂停" : loading ? "更新中" : "自动更新"}{updated ? ` · ${updated.toLocaleTimeString("zh-CN", { hour12: false })}` : ""}</span><button type="button" onClick={() => setCreateOpen(true)}><IconPlus />新建节点</button><button className="icon-btn" title={paused ? "继续自动更新" : "暂停自动更新"} onClick={() => setPaused((value) => !value)}>{paused ? <IconPlay /> : <IconPause />}</button><button className="icon-btn" title="立即采集" disabled={loading} onClick={() => void load(true)}><IconRefresh /></button></div></div>
    {error && <p className="err">资源更新失败：{error}</p>}
    <section className="panel engine-update-panel">
      <div className="resource-section-head"><div><h2>引擎版本</h2></div><div className="row"><button type="button" className="secondary" onClick={() => void onEngineCheck()} disabled={!!engineBusy}>{engineBusy === "check" ? "检查中…" : "检查更新"}</button><button type="button" onClick={() => void onEngineStart()} disabled={!!engineBusy || upToDate}>{engineBusy === "start" ? "下发中…" : upToDate ? "已是最新" : "全部更新"}</button></div></div>
      <div className="table-wrap"><table><thead><tr><th>引擎</th><th>最新版本</th><th>节点结果</th><th /></tr></thead><tbody>{(["claude", "codex"] as const).map((engine) => { const nodeIds = [...new Set([...Object.keys(nodeVersions), ...Object.keys(engineUpdate?.nodes || {})])]; const results = nodeIds.map((nodeId) => ({ nodeId, name: nodeName(nodeId), installed: nodeVersions[nodeId]?.[engine] || "", probeError: nodeVersions[nodeId]?.error || "", ...(engineUpdate?.nodes?.[nodeId]?.[engine] || {}) })); const failed = results.filter((item) => item.state === "failed" && item.installed !== item.target_version); return <tr key={engine}><td><strong>{engine === "claude" ? "Claude Code" : "Codex"}</strong></td><td className="mono">{latest[engine] || (engineBusy === "check" ? "检查中…" : "未检查")}</td><td>{results.length ? results.map((item) => { const progress = !!item.state && !ENGINE_SETTLED.has(item.state) && !(item.installed && item.installed === item.target_version); const tone = progress ? (item.state === "failed" ? "danger" : "warn") : !item.installed ? "warn" : latest[engine] && item.installed !== latest[engine] ? "warn" : "ok"; return <span className={`badge ${tone}`} key={item.nodeId} title={item.probeError || undefined}>{item.name} {progress ? `${engineUpdateLabel(item.state)}${item.target_version ? ` → ${item.target_version}` : ""}${item.error ? `：${item.error}` : ""}` : item.installed || "版本未知"}</span>; }) : engineBusy === "check" ? "检查中…" : "无在线节点"}</td><td>{failed.length > 0 && <button type="button" className="secondary" disabled={!!engineBusy} onClick={() => void onEngineStart()}>重试</button>}{engineUpdate?.nodes && <button type="button" className="secondary" disabled={!!engineBusy} onClick={() => void onEngineRollback(engine)}>回滚</button>}</td></tr>; })}</tbody></table></div>
    </section>{rows.some((row) => row.error || nodeStatus(row.node).tone !== "ok") && <p className="resource-warning">部分节点离线或采集失败，见下方各节点。</p>}
    <div className="resource-metrics">{[["在线节点", `${totals.online} / ${rows.length}`], ["分配账号", String(totals.users)], ["活动会话", String(totals.sessions)], ["Agent 进程", String(totals.processes)], ["总内存", totals.memoryTotal ? `${bytes(totals.memoryUsed)} / ${bytes(totals.memoryTotal)}` : "不可用"]].map(([label, value]) => <div className="resource-metric" key={label}><div className="resource-metric-head"><span>{label}</span><strong>{value}</strong></div></div>)}</div>
    {registrations.length > 0 && <section className="resource-pending"><div className="resource-section-head"><div><h2>待审批的节点</h2></div></div><div className="table-wrap"><table><thead><tr><th>节点</th><th>名称</th><th>地址</th><th>来源</th><th>首次报到</th><th>次数</th><th /></tr></thead><tbody>{registrations.map((entry) => <tr key={entry.node_id}><td><span className="resource-sub mono">{entry.node_id}</span>{entry.reason === "credential_mismatch" && <span className="badge warn">凭证与现有记录不符</span>}</td><td><input value={registrationName(entry)} onChange={(event) => setRegistrationNames((current) => ({ ...current, [entry.node_id]: event.target.value }))} aria-label="节点名称" /></td><td className="mono muted">{entry.public_url}</td><td className="mono muted">{entry.source_ip || "不可用"}</td><td>{time(entry.first_seen_at)}</td><td>{entry.attempts}</td><td className="resource-pending-actions"><button type="button" disabled={registrationBusy === entry.node_id} onClick={() => void onRegistration(entry, true)}>{registrationBusy === entry.node_id ? "处理中…" : "批准"}</button><button type="button" className="secondary" disabled={registrationBusy === entry.node_id} onClick={() => void onRegistration(entry, false)}>拒绝</button></td></tr>)}</tbody></table></div></section>}
    {rows.map((row) => { const status = nodeStatus(row.node); const host = system(row); const counts = nodeCounts(row); const stale = snapshotStale(row); const cpu = pick(host, "cpu.usage_percent", "cpu_percent"), memoryUsed = pick(host, "memory.used_bytes", "memory_used_bytes"), memoryTotal = pick(host, "memory.total_bytes", "memory_total_bytes"), diskUsed = pick(host, "disk.used_bytes", "disk_used_bytes"), diskTotal = pick(host, "disk.total_bytes", "disk_total_bytes"); return <section key={row.node.id}><div className="resource-section-head"><div><h2><Link className="link" to={`/nodes/${encodeURIComponent(row.node.id)}`}>{row.node.name}</Link></h2><span>{row.node.id} · {counts.users.length} 个账号 · 快照 {time(pick(row.snapshot, "cached_at", "collected_at") || row.node.resource?.collected_at)}{stale && <span className="badge warn" style={{ marginLeft: ".4rem" }} title="超过 30 秒没更新，点「立即采集」重新拉取">快照已过期</span>}</span></div><Link className="link" to={`/nodes/${encodeURIComponent(row.node.id)}`}>进入详情</Link></div>{row.error && <p className="err">采集失败：{row.error}</p>}<div className="table-wrap"><table><thead><tr><th>状态</th><th>地址</th><th>CPU</th><th>内存</th><th>磁盘</th><th>会话</th><th>进程</th><th>最后心跳</th></tr></thead><tbody><tr><td><span className={`badge ${status.tone}`}>{status.label}</span></td><td className="mono muted">{row.node.public_url || "不可用"}</td><td>{percent(cpu)}</td><td>{memoryUsed != null && memoryTotal != null ? `${bytes(memoryUsed)} / ${bytes(memoryTotal)}` : percent(pick(host, "memory.usage_percent", "memory_percent"))}</td><td>{diskUsed != null && diskTotal != null ? `${bytes(diskUsed)} / ${bytes(diskTotal)}` : percent(pick(host, "disk.usage_percent", "disk_percent"))}</td><td>{counts.sessions}</td><td>{counts.processes}</td><td>{time(row.node.last_heartbeat_at)}</td></tr></tbody></table></div><div className="table-wrap resource-table-wrap"><table className="resource-table"><thead><tr><th>{sortButton("账号", "name")}</th><th>{sortButton("CPU", "cpu")}</th><th>{sortButton("内存（PSS）", "memory")}</th><th>{sortButton("进程", "processes")}</th><th>{sortButton("会话", "sessions")}</th><th>{sortButton("磁盘 / 配额", "disk")}</th><th>{sortButton("daemon", "daemon")}</th><th>{sortButton("最近活动", "activity")}</th></tr></thead><tbody>{sorted(counts.users).flatMap((user): ReactNode[] => { const key = `${row.node.id}:${user.id}`, open = expanded.has(key); return [<tr key={key} className={open ? "resource-row-open" : undefined}><td><Link className="link" to={`/operators/${encodeURIComponent(user.id)}`}><strong>{user.name}</strong></Link><span className="resource-sub">{user.id}</span></td><td title={engineSplit(user, (engine) => engine.cpu, percent)}>{percent(user.cpu)}</td><td title={engineSplit(user, (engine) => engine.memory, bytes)}>{bytes(user.memory)}</td><td title={engineSplit(user, (engine) => engine.processes, count)}>{count(user.processes)}</td><td>{user.sessionCount === null ? "不可用" : count(user.sessionCount)}</td><td><div>{diskText(user)}</div><button className="resource-workspace-toggle" aria-expanded={open} onClick={() => toggle(key)}>{open ? "收起明细" : `查看 ${user.workspaces.length} 个工作区`}<IconChevron className={open ? "open" : undefined} /></button></td><td>{user.engines.map((engine) => <span className={`badge ${daemonTone(engine.daemon)}`} key={engine.key} title={`${engine.label} daemon ${engine.daemon}`}>{engine.label} {engine.daemon}</span>)}</td><td>{time(user.activity)}</td></tr>, ...(open ? [<tr className="resource-detail-row" key={`${key}:detail`}><td colSpan={8}><OperatorResourceDetails user={user} /></td></tr>] : [])]; })}{!counts.users.length && <tr><td colSpan={8}><div className="empty">该节点快照中暂无账号资源数据</div></td></tr>}</tbody></table></div></section>; })}
    {!rows.length && !loading && <div className="empty">尚未注册 Execution Node</div>}
    <Modal open={createOpen} title="新建节点" onClose={() => setCreateOpen(false)} footer={<><button type="button" className="secondary" onClick={() => setCreateOpen(false)} disabled={createBusy}>取消</button><button type="submit" form="create-node-form" disabled={createBusy || !name.trim() || !publicUrl.trim()}>{createBusy ? "创建中…" : "创建节点"}</button></>}><form id="create-node-form" onSubmit={onCreate}><div className="form-section"><div className="row"><label>节点名称<input autoFocus value={name} onChange={(event) => setName(event.target.value)} required autoComplete="off" /></label><label>公开地址<input value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} required placeholder="https://node.example.com" /></label></div></div></form></Modal>
    {credential && <NodeCredentialModal title="节点创建成功" credential={credential} onClose={() => setCredential("")} />}
  </div>;
}
