import { ChangeEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  checkEngineUpdates, deleteNodeImage, getEngineNodeVersions, getEngineUpdateStatus, getNodeUpgradeLog, getNodeUpgradeOverview, listNodes,
  rollbackEngineUpdates, startEngineUpdates, startNodeUpgrade,
  type ControlPlaneNode, type EngineKey, type EngineUpdateState, type NodeImage, type NodeUpgradeOverview,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import { bytes, dotTone, time } from "../components/nodeResources";
import { nodeStatus } from "../components/NodeSelect";
import { PageBody, PageHeader, StatusDot, toast, type Tone } from "../components/ui";
import { IconRefresh, IconUpload } from "../icons";
import "../styles/nodes.css";

const IMAGE_NAME = /^beatrice-execution-node-(.+)\.tar$/;
const JOB_LABEL: Record<string, [string, Tone]> = {
  queued: ["等待执行器领取", "warn"],
  running: ["执行中", "warn"],
  succeeded: ["已完成", "ok"],
  failed: ["失败", "bad"],
};

function engineUpdateLabel(state?: string): string {
  const labels: Record<string, string> = {
    pending: "等待更新",
    downloading: "下载校验中",
    takeover: "正在接管",
    applied: "已接管",
    failed: "更新失败",
    offline: "离线，等待上线",
    rolled_back: "已回滚",
  };
  return labels[state || ""] || "尚未下发";
}

// 这些状态表示这一轮更新已结束，节点结果直接显示实测版本；其余状态显示更新进度。
// 节点也可能经心跳自行装好目标版本而控制面记录没跟上，实测已是目标版本时同样按结束算。
const ENGINE_SETTLED = new Set(["applied", "rolled_back"]);
const ENGINE_KEYS = ["claude", "codex"] as const;
const engineLabel = (engine: EngineKey) => (engine === "claude" ? "Claude Code" : "Codex");

function message(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

function versionParts(version: string) {
  return version.split(/[.-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part));
}

/** 只用来提示「这是降级」，比较主次补丁号即可。 */
function isOlder(version: string, than: string | null | undefined) {
  if (!than) return false;
  const [a, b] = [versionParts(version), versionParts(than)];
  for (let i = 0; i < 3; i += 1) {
    if (typeof a[i] === "number" && typeof b[i] === "number" && a[i] !== b[i]) return (a[i] as number) < (b[i] as number);
  }
  return false;
}

export default function NodeUpgradePage() {
  const { token } = useAuth();
  const [overview, setOverview] = useState<NodeUpgradeOverview | null>(null);
  const [nodes, setNodes] = useState<ControlPlaneNode[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [upload, setUpload] = useState<{ version: string; progress: number } | null>(null);
  const [confirm, setConfirm] = useState<NodeImage | null>(null);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<{ jobId: string; text: string; offset: number }>({ jobId: "", text: "", offset: 0 });
  const logRef = useRef(log);
  logRef.current = log;
  const selectionReady = useRef(false);
  const [latest, setLatest] = useState<Record<string, string>>({});
  const [nodeVersions, setNodeVersions] = useState<Record<string, { claude?: string | null; codex?: string | null; error?: string }>>({});
  const [engineUpdate, setEngineUpdate] = useState<EngineUpdateState | null>(null);
  const [engineBusy, setEngineBusy] = useState("");
  const [engineConfirm, setEngineConfirm] = useState<{ engines?: EngineKey[]; nodeIds?: string[]; text: string } | null>(null);
  const wasUpdating = useRef(false);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const [next, nodeList] = await Promise.all([getNodeUpgradeOverview(token), listNodes(token)]);
      setOverview(next);
      setNodes(nodeList);
      if (!selectionReady.current) {
        selectionReady.current = true;
        setSelected(new Set(nodeList.map((node) => node.id)));
      }
    } catch (reason) {
      setError(message(reason));
    }
  }, [token]);

  const job = overview?.jobs[0];
  const active = !!job && (job.status === "queued" || job.status === "running");

  // 最近一单的日志按偏移量增量拉；任务没结束就 2 秒一轮。
  const pullLog = useCallback(async () => {
    if (!token || !job) return;
    const current = logRef.current.jobId === job.id ? logRef.current : { jobId: job.id, text: "", offset: 0 };
    try {
      const chunk = await getNodeUpgradeLog(token, job.id, current.offset);
      setLog({ jobId: job.id, text: current.text + chunk.text, offset: chunk.offset });
      if (chunk.job.status !== job.status) void load();
    } catch (reason) {
      setError(message(reason));
    }
  }, [token, job, load]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    void pullLog();
    if (!active) return;
    const id = window.setInterval(() => void pullLog(), 2000);
    return () => window.clearInterval(id);
  }, [pullLog, active]);
  useEffect(() => {
    const id = window.setInterval(() => { if (!document.hidden) void load(); }, 10000);
    return () => window.clearInterval(id);
  }, [load]);

  const onFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files || [])];
    event.target.value = "";
    if (!token) return;
    const tar = files.find((file) => IMAGE_NAME.test(file.name));
    const sig = files.find((file) => tar && file.name === `${tar.name}.sig`);
    if (!tar || !sig) {
      setError("请同时选中发布包 images/ 下的 beatrice-execution-node-<版本>.tar 和同名 .sig 签名文件");
      return;
    }
    const version = IMAGE_NAME.exec(tar.name)![1];
    const signature = (await sig.text()).trim();
    setError("");
    setUpload({ version, progress: 0 });
    const request = new XMLHttpRequest();
    request.open("PUT", `/admin/node-images/${encodeURIComponent(version)}`);
    request.setRequestHeader("Authorization", `Bearer ${token}`);
    request.setRequestHeader("X-Release-Signature", signature);
    request.upload.onprogress = (progress) => {
      if (progress.lengthComputable) setUpload({ version, progress: Math.round((progress.loaded / progress.total) * 100) });
    };
    request.onload = () => {
      setUpload(null);
      if (request.status >= 200 && request.status < 300) return void load();
      let body: any = {};
      try { body = JSON.parse(request.responseText || "{}"); } catch { body = {}; }
      setError(`上传失败：${body?.detail?.error || body?.error || request.statusText}`);
    };
    request.onerror = () => { setUpload(null); setError("网络错误，上传失败"); };
    request.send(tar);
  };

  const onDelete = async (image: NodeImage) => {
    if (!token) return;
    try { setOverview(await deleteNodeImage(token, image.version)); } catch (reason) { setError(message(reason)); }
  };

  const onStart = async () => {
    if (!token || !confirm) return;
    setBusy(true);
    try {
      await startNodeUpgrade(token, confirm.version, [...selected]);
      setConfirm(null);
      await load();
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  };

  const loadEngineUpdate = useCallback(async () => {
    if (!token) return;
    try { setEngineUpdate(await getEngineUpdateStatus(token)); } catch (reason) { setError(message(reason)); }
  }, [token]);
  const onEngineCheck = useCallback(async () => {
    if (!token) return;
    setEngineBusy("check");
    try {
      const [checked, installed] = await Promise.allSettled([checkEngineUpdates(token), getEngineNodeVersions(token)]);
      if (checked.status === "fulfilled") setLatest(checked.value.versions);
      if (installed.status === "fulfilled") setNodeVersions(installed.value.nodes);
      const failed = [checked, installed].find((item): item is PromiseRejectedResult => item.status === "rejected");
      if (failed) setError(message(failed.reason));
    } finally { setEngineBusy(""); }
  }, [token]);
  // 最新版本只放页面里：存进 engine.update 的 targets 会经心跳让节点自动开始更新。
  useEffect(() => { void onEngineCheck(); }, [onEngineCheck]);
  useEffect(() => {
    void loadEngineUpdate();
    const id = window.setInterval(() => { if (!document.hidden) void loadEngineUpdate(); }, 5000);
    return () => window.clearInterval(id);
  }, [loadEngineUpdate]);
  const updating = Object.values(engineUpdate?.nodes || {}).some((values) => Object.values(values || {}).some((item) => !!item?.state && !["applied", "rolled_back", "failed", "offline"].includes(item.state)));
  useEffect(() => {
    if (wasUpdating.current && !updating && token) void getEngineNodeVersions(token).then((result) => setNodeVersions(result.nodes), () => undefined);
    wasUpdating.current = updating;
  }, [updating, token]);

  const nodeName = (id: string) => nodes.find((node) => node.id === id)?.name || id;
  const outdated = Object.entries(nodeVersions).flatMap(([nodeId, versions]) => ENGINE_KEYS.filter((engine) => latest[engine] && versions[engine] !== latest[engine]).map((engine) => `${nodeName(nodeId)} 的 ${engineLabel(engine)}`));
  const upToDate = !!latest.claude && !!latest.codex && Object.keys(nodeVersions).length > 0 && outdated.length === 0;
  const askEngineStart = (scope: { engines?: EngineKey[]; nodeIds?: string[] } = {}) => {
    const target = scope.engines || scope.nodeIds
      ? `${(scope.nodeIds || []).map(nodeName).join("、") || "所有节点"} 的 ${(scope.engines || ENGINE_KEYS).map(engineLabel).join("、")}`
      : outdated.join("、");
    setEngineConfirm({ ...scope, text: `${target ? `将更新：${target}。` : "所有节点将更新 Claude Code 和 Codex。"}对应引擎正在跑的任务会中断。继续吗？` });
  };
  const onEngineStart = async () => {
    if (!token || !engineConfirm) return;
    const { engines, nodeIds } = engineConfirm;
    setEngineConfirm(null);
    setEngineBusy("start");
    try { setEngineUpdate(await startEngineUpdates(token, { engines, nodeIds })); toast("已下发引擎更新"); } catch (reason) { setError(message(reason)); } finally { setEngineBusy(""); }
  };
  const onEngineRollback = async (engine: EngineKey, nodeId?: string) => {
    if (!token) return;
    setEngineBusy(`rollback:${engine}`);
    try { setEngineUpdate(await rollbackEngineUpdates(token, engine, nodeId)); } catch (reason) { setError(message(reason)); } finally { setEngineBusy(""); }
  };

  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const seen = overview?.upgrader.last_seen_at ? new Date(overview.upgrader.last_seen_at).getTime() : 0;
  const upgraderOnline = Date.now() - seen < 30000;
  const selectedNodes = nodes.filter((node) => selected.has(node.id));
  const downgrade = !!confirm && selectedNodes.some((node) => isOlder(confirm.version, node.server_version));
  const refreshAll = () => { void load(); void onEngineCheck(); void loadEngineUpdate(); };
  const engineNodeIds = [...new Set([...Object.keys(nodeVersions), ...Object.keys(engineUpdate?.nodes || {})])];

  return <>
    <PageHeader
      title="升级与引擎"
      desc="引擎（Claude Code / Codex）版本更新，以及执行节点镜像升级"
      actions={<>
        <button type="button" className="secondary" title="刷新" onClick={refreshAll}><IconRefresh />刷新</button>
        <label className={`btn file-button ${upload ? "disabled" : ""}`}>
          <IconUpload />{upload ? `上传 ${upload.version} ${upload.progress}%` : "上传节点镜像"}
          <input type="file" multiple accept=".tar,.sig" disabled={!!upload} onChange={(event) => void onFiles(event)} />
        </label>
      </>}
    />
    <PageBody>
      {error && <p className="err">{error}</p>}

      <div className="nd-sec-head">
        <div><h2>引擎版本</h2><p>各节点 Claude Code / Codex 的实测版本与更新进度</p></div>
        <div className="nd-eng-head" style={{ padding: 0 }}>
          <button type="button" className="secondary" onClick={() => void onEngineCheck()} disabled={!!engineBusy}>{engineBusy === "check" ? "检查中…" : "检查更新"}</button>
          <button type="button" onClick={() => askEngineStart()} disabled={!!engineBusy || upToDate}>{engineBusy === "start" ? "下发中…" : upToDate ? "已是最新" : "全部更新"}</button>
        </div>
      </div>
      <div className="card">
        {ENGINE_KEYS.map((engine) => {
          const results = engineNodeIds.map((nodeId) => ({ nodeId, name: nodeName(nodeId), installed: nodeVersions[nodeId]?.[engine] || "", probeError: nodeVersions[nodeId]?.error || "", ...(engineUpdate?.nodes?.[nodeId]?.[engine] || {}) }));
          const failed = results.filter((item) => item.state === "failed" && item.installed !== item.target_version);
          return <div className="nd-eng" key={engine}>
            <div className="nd-eng-head">
              <strong>{engineLabel(engine)}</strong>
              <span className="nd-sub">最新版本 <span className="mono">{latest[engine] || (engineBusy === "check" ? "检查中…" : "未检查")}</span></span>
              <span className="sp" />
              <span className="acts">
                {failed.length > 0 && <button type="button" className="secondary sm" disabled={!!engineBusy} onClick={() => askEngineStart({ engines: [engine], nodeIds: failed.map((item) => item.nodeId) })}>重试</button>}
                {results.some((item) => !!latest[engine] && item.installed !== latest[engine]) && <button type="button" className="secondary sm" disabled={!!engineBusy} onClick={() => askEngineStart({ engines: [engine] })}>更新此引擎</button>}
                {engineUpdate?.nodes && <button type="button" className="secondary sm" disabled={!!engineBusy} onClick={() => void onEngineRollback(engine)}>回滚</button>}
              </span>
            </div>
            <div className="grid">
              {results.map((item) => {
                const progress = !!item.state && !ENGINE_SETTLED.has(item.state) && !(item.installed && item.installed === item.target_version);
                const tone: Tone = progress ? (item.state === "failed" ? "bad" : "warn") : !item.installed ? "warn" : latest[engine] && item.installed !== latest[engine] ? "warn" : "ok";
                const stale = !progress && !!latest[engine] && item.installed !== latest[engine];
                return <div className="gr" key={item.nodeId}>
                  <span className="name">{item.name}</span>
                  <span className="c" title={item.probeError || undefined}>
                    <StatusDot tone={tone}>{progress ? `${engineUpdateLabel(item.state)}${item.target_version ? ` → ${item.target_version}` : ""}${item.error ? `：${item.error}` : ""}` : item.installed || "版本未知"}</StatusDot>
                  </span>
                  <span className="acts">
                    {stale && <button type="button" className="secondary sm" title={`只更新 ${item.name} 的 ${engineLabel(engine)}`} disabled={!!engineBusy} onClick={() => askEngineStart({ engines: [engine], nodeIds: [item.nodeId] })}>更新</button>}
                    {!!item.state && <button type="button" className="quiet sm" title={`只回滚 ${item.name} 的 ${engineLabel(engine)}`} disabled={!!engineBusy} onClick={() => void onEngineRollback(engine, item.nodeId)}>回滚</button>}
                  </span>
                </div>;
              })}
              {!results.length && <div className="empty">{engineBusy === "check" ? "检查中…" : "无在线节点"}</div>}
            </div>
          </div>;
        })}
      </div>

      <div className="nd-sec-head">
        <div><h2>节点镜像</h2><p>升级执行节点本身。只接受发版私钥签过名的镜像包；选中的节点会一起停服</p></div>
      </div>
      {overview && !overview.upgrader.configured && <div className="card"><div className="nd-note warn bare">控制面没有配置执行器令牌（AWB_UPGRADER_TOKEN），升级任务不会被执行。按 CP 部署手册部署 Node 升级执行器后再用。</div></div>}
      {overview?.upgrader.configured && !upgraderOnline && <div className="card"><div className="nd-note warn bare">执行器{seen ? `最后在线 ${time(overview.upgrader.last_seen_at)}` : "还没连上控制面"}，发起的升级会一直排队，直到它上线。</div></div>}

      <section className="sec">
        <h2>选择节点</h2>
        <div className="card grid nd-pick">
          <div className="gr th"><span /><span>节点</span><span>状态</span><span>当前版本</span><span>最后心跳</span></div>
          {nodes.map((node) => {
            const status = nodeStatus(node);
            return <div className="gr" key={node.id}>
              <span><input type="checkbox" aria-label={`选择 ${node.name}`} checked={selected.has(node.id)} onChange={() => toggle(node.id)} /></span>
              <span className="name">{node.name} <span className="mono nd-sub">{node.id}</span></span>
              <span><StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot></span>
              <span className="c mono">{node.server_version || "未知"}</span>
              <span className="c">{time(node.last_heartbeat_at)}</span>
            </div>;
          })}
          {!nodes.length && <div className="empty">还没有节点</div>}
        </div>
      </section>

      <section className="sec">
        <h2>镜像列表</h2>
        <div className="card grid nd-img">
          <div className="gr th"><span>版本</span><span>大小</span><span>SHA256</span><span>上传时间</span><span /></div>
          {(overview?.images || []).map((image) => <div className="gr" key={image.version}>
            <span className="name mono">{image.version}</span>
            <span className="c">{bytes(image.size)}</span>
            <span className="c mono" title={image.sha256}>{image.sha256.slice(0, 12)}…</span>
            <span className="c">{time(image.uploaded_at)}</span>
            <span className="acts">
              <button type="button" className="sm" disabled={active || !selected.size} onClick={() => setConfirm(image)}>升级到此版本</button>
              <button type="button" className="secondary sm" disabled={active && job?.version === image.version} onClick={() => void onDelete(image)}>删除</button>
            </span>
          </div>)}
          {!overview?.images.length && <div className="empty">还没有上传节点镜像</div>}
        </div>
      </section>

      {job && <section className="sec">
        <h2>最近一次升级</h2>
        <div className="card">
          <div className="nd-eng-head">
            <StatusDot tone={JOB_LABEL[job.status][1]}>{JOB_LABEL[job.status][0]}</StatusDot>
            <span className="nd-sub">{job.node_ids.map(nodeName).join("、")} → {job.version} · 发起于 {time(job.created_at)}{job.finished_at ? ` · 结束于 ${time(job.finished_at)}` : ""}</span>
          </div>
          {job.error && <p className="err" style={{ margin: "4px 16px" }}>{job.error}</p>}
          {Object.keys(job.results).length > 0 && <div className="nd-eng-head">{Object.entries(job.results).map(([id, result]) => <StatusDot key={id} tone={result === "succeeded" ? "ok" : "bad"}>{nodeName(id)} {result === "succeeded" ? "已升级" : "失败"}</StatusDot>)}</div>}
          <pre className="mono nd-log">{log.jobId === job.id && log.text ? log.text : "暂无日志"}</pre>
        </div>
      </section>}
    </PageBody>

    <ConfirmDialog
      open={!!engineConfirm}
      title="更新引擎"
      danger
      busy={!!engineBusy}
      confirmLabel="开始更新"
      body={<p>{engineConfirm?.text}</p>}
      onConfirm={() => void onEngineStart()}
      onCancel={() => setEngineConfirm(null)}
    />
    <ConfirmDialog
      open={!!confirm}
      title={`把 ${selectedNodes.length} 台节点升级到 ${confirm?.version || ""}`}
      danger
      busy={busy}
      confirmLabel="开始升级"
      body={<>
        <p>{selectedNodes.map((node) => `${node.name}（${node.server_version || "版本未知"}）`).join("、")}</p>
        <p>这些节点会先全部停服，再一起换成新版本；正在跑的会话和任务会中断。哪台起不来会自动换回原来的镜像。</p>
        <p>开始前请先暂停用户访问，并让 DBA 备份数据库。</p>
        {downgrade && <p className="err">这是降级。如果新版本改过表结构，旧版本起不来，会被自动换回。</p>}
      </>}
      onConfirm={() => void onStart()}
      onCancel={() => setConfirm(null)}
    />
  </>;
}
