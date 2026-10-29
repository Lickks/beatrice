import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  approveNodeRegistration, createNode, getNodeRuntimeSnapshot, listNodeRegistrations, listNodes, refuseNodeRegistration,
  type NodeRegistration,
} from "../../api";
import { useAuth } from "../../auth";
import Modal from "../../components/Modal";
import NodeCredentialModal from "../../components/NodeCredentialModal";
import { bytes, number, pick } from "../../components/nodeResources";
import { nodeStatus } from "../../components/NodeSelect";
import { EmptyState, ErrorBar, PageHeader, toast } from "../../components/ui";
import { IconPause, IconPlay, IconPlus, IconRefresh } from "../../icons";
import "../../styles/nodes.css";
import NodeDetail, { parseTab, type Tab } from "./NodeDetail";
import NodeList from "./NodeList";
import NodeOverview from "./NodeOverview";
import { message, nodeCounts, system, useEngineVersions, type NodeRow } from "./shared";

// C5（冻结决策）：自动刷新只读 CP 已接收的心跳快照（≤30 秒陈旧 + stale 标识），
// 不产生任何节点 probe；首帧与手动「立即采集」才直打节点完整 probe。
const POLL_MS = 60000;

/** /nodes 与 /nodes/:nodeId 共用：左侧列表常驻，右侧是总览或选中节点的详情。 */
export default function NodesWorkbench() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const { nodeId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = parseTab(params.get("tab"));
  const { latest, versions, checking, reload: reloadVersions } = useEngineVersions(token);

  const [rows, setRows] = useState<NodeRow[]>([]);
  const [registrations, setRegistrations] = useState<NodeRegistration[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [paused, setPaused] = useState(false);
  const [updated, setUpdated] = useState<Date | null>(null);
  const [collecting, setCollecting] = useState(false);
  const [filter, setFilter] = useState("");
  const [busyId, setBusyId] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [name, setName] = useState("");
  const [publicUrl, setPublicUrl] = useState("");
  const [credential, setCredential] = useState("");
  const inFlight = useRef(false);

  const snapshotOf = useCallback(async (id: string, refresh: boolean): Promise<Pick<NodeRow, "snapshot" | "error">> => {
    try { return { snapshot: await getNodeRuntimeSnapshot(token!, id, refresh || undefined), error: "" }; } catch (reason) { return { snapshot: {}, error: message(reason) }; }
  }, [token]);

  const load = useCallback(async (refresh = false) => {
    if (!token || inFlight.current) return;
    inFlight.current = true; setLoading(true);
    try {
      const nodes = await listNodes(token);
      const values = await Promise.all(nodes.map(async (node): Promise<NodeRow> => ({ node, ...(await snapshotOf(node.id, refresh)) })));
      setRows(values);
      setRegistrations(await listNodeRegistrations(token));
      setError(""); setUpdated(new Date()); setLoaded(true);
    } catch (reason) { setError(message(reason)); } finally { setLoading(false); inFlight.current = false; }
  }, [token, snapshotOf]);

  useEffect(() => {
    void load(true);
    if (paused) return;
    const id = window.setInterval(() => { if (!document.hidden) void load(); }, POLL_MS);
    return () => window.clearInterval(id);
  }, [load, paused]);
  // 回到前台时快照多半已过 30s 陈旧线，补读一次，不等下一个 tick。
  useEffect(() => {
    if (paused) return;
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [load, paused]);

  /** 只对选中的这台直打 probe，不动其它节点。 */
  const collectOne = useCallback(async (id: string) => {
    setCollecting(true);
    try {
      const next = await snapshotOf(id, true);
      setRows((current) => current.map((row) => (row.node.id === id ? { ...row, ...next } : row)));
      setUpdated(new Date());
    } finally { setCollecting(false); }
  }, [snapshotOf]);
  const collectAll = () => { void load(true); void reloadVersions(); };

  // 选中节点时只采这一台，避免点一下就让所有节点各被 probe 一遍。
  const selected = rows.find((row) => row.node.id === nodeId);
  const selectedKnown = useRef("");
  useEffect(() => {
    if (!selected || selectedKnown.current === selected.node.id) return;
    selectedKnown.current = selected.node.id;
    void collectOne(selected.node.id);
  }, [selected, collectOne]);
  useEffect(() => { if (!nodeId) selectedKnown.current = ""; }, [nodeId]);

  const select = (id: string) => navigate(`/nodes/${encodeURIComponent(id)}${params.get("tab") ? `?tab=${tab}` : ""}`);
  const setTab = (next: Tab) => setParams((current) => { const copy = new URLSearchParams(current); copy.set("tab", next); return copy; }, { replace: true });

  const onDecide = async (entry: NodeRegistration, approve: boolean, nameValue: string) => {
    if (!token) return;
    setBusyId(entry.node_id); setError("");
    try {
      if (approve) await approveNodeRegistration(token, entry.node_id, nameValue.trim() || entry.name);
      else await refuseNodeRegistration(token, entry.node_id);
      toast(approve ? "已批准，节点可以使用了" : "已拒绝，不会创建节点");
      await load(true);
    } catch (reason) { setError(message(reason)); } finally { setBusyId(""); }
  };

  const onCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    setCreateBusy(true); setError("");
    try {
      const result = await createNode(token, { name: name.trim(), public_url: publicUrl.trim() });
      setName(""); setPublicUrl(""); setCreateOpen(false); setCredential(result.credential);
      await load(true);
    } catch (reason) { setError(message(reason)); } finally { setCreateBusy(false); }
  };

  const totals = useMemo(() => rows.reduce((acc, row) => {
    const counts = nodeCounts(row); const host = system(row);
    return {
      online: acc.online + (nodeStatus(row.node).tone === "ok" ? 1 : 0), users: acc.users + counts.users, sessions: acc.sessions + counts.sessions,
      memoryUsed: acc.memoryUsed + (number(pick(host, "memory.used_bytes", "memory_used_bytes")) || 0),
      memoryTotal: acc.memoryTotal + (number(pick(host, "memory.total_bytes", "memory_total_bytes")) || 0),
    };
  }, { online: 0, users: 0, sessions: 0, memoryUsed: 0, memoryTotal: 0 }), [rows]);
  const summary = rows.length
    ? `在线 ${totals.online} / ${rows.length} · 账号 ${totals.users} · 活动会话 ${totals.sessions} · 总内存 ${totals.memoryTotal ? `${bytes(totals.memoryUsed)} / ${bytes(totals.memoryTotal)}` : "不可用"}`
    : undefined;

  const missing = !!nodeId && loaded && !selected;
  return <>
    <PageHeader title="节点" count={rows.length || undefined} desc={summary} busy={checking && !loading} actions={<>
      <span className="resource-update-state">{paused ? "已暂停" : loading ? "更新中" : "自动更新"}{updated ? ` · ${updated.toLocaleTimeString("zh-CN", { hour12: false })}` : ""}</span>
      <button type="button" className="icon-btn" title={paused ? "继续自动更新" : "暂停自动更新"} aria-label={paused ? "继续自动更新" : "暂停自动更新"} onClick={() => setPaused((value) => !value)}>{paused ? <IconPlay /> : <IconPause />}</button>
      <button type="button" className="icon-btn" title="立即采集全部节点" aria-label="立即采集全部节点" disabled={loading} onClick={collectAll}><IconRefresh /></button>
      <button type="button" onClick={() => setCreateOpen(true)}><IconPlus />新建节点</button>
    </>} />
    <div className={`nw-shell${nodeId ? " has-sel" : ""}`}>
      <aside className="nw-list-pane">
        <NodeList rows={rows} registrations={registrations} selectedId={nodeId} loading={loading && !loaded} busyId={busyId} latest={latest} versions={versions}
          filter={filter} onFilter={setFilter} onSelect={select} onDecide={(entry, approve, nameValue) => void onDecide(entry, approve, nameValue)} />
      </aside>
      <section className="nw-main">
        {error && <ErrorBar onRetry={collectAll}>资源更新失败：{error}</ErrorBar>}
        {selected ? <NodeDetail
          key={selected.node.id} row={selected} latest={latest} versions={versions} collecting={collecting} tab={tab} onTab={setTab}
          onCollect={() => collectOne(selected.node.id)} onReload={() => load()} onDeleted={() => { toast("节点已删除"); navigate("/nodes"); void load(true); }}
        /> : missing ? <div className="card"><EmptyState>没有找到这个节点，可能已被删除。<button type="button" className="secondary sm" onClick={() => navigate("/nodes")}>回到全部节点</button></EmptyState></div>
          : nodeId ? <div className="card"><EmptyState loading /></div>
          : <NodeOverview rows={rows} latest={latest} versions={versions} loading={loading && !loaded} onSelect={select} onCreate={() => setCreateOpen(true)} />}
      </section>
    </div>
    <Modal open={createOpen} title="新建节点" onClose={() => setCreateOpen(false)} footer={<>
      <button type="button" className="secondary" onClick={() => setCreateOpen(false)} disabled={createBusy}>取消</button>
      <button type="submit" form="create-node-form" disabled={createBusy || !name.trim() || !publicUrl.trim()}>{createBusy ? "创建中…" : "创建节点"}</button>
    </>}>
      <form id="create-node-form" onSubmit={onCreate}>
        <div className="form-section"><div className="row">
          <label>节点名称<input autoFocus value={name} onChange={(event) => setName(event.target.value)} required autoComplete="off" /></label>
          <label>公开地址<input value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} required placeholder="https://node.example.com" /></label>
        </div></div>
      </form>
    </Modal>
    {credential && <NodeCredentialModal title="节点创建成功" credential={credential} onClose={() => setCredential("")} />}
  </>;
}
