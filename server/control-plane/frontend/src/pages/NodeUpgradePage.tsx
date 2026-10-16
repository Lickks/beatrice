import { ChangeEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  deleteNodeImage, getNodeUpgradeLog, getNodeUpgradeOverview, listNodes, startNodeUpgrade,
  type ControlPlaneNode, type NodeImage, type NodeUpgradeOverview,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import { bytes, time } from "../components/nodeResources";
import { nodeStatus } from "../components/NodeSelect";
import { IconRefresh, IconUpload } from "../icons";

const IMAGE_NAME = /^beatrice-execution-node-(.+)\.tar$/;
const JOB_LABEL: Record<string, [string, string]> = {
  queued: ["等待执行器领取", "warn"],
  running: ["执行中", "warn"],
  succeeded: ["已完成", "ok"],
  failed: ["失败", "danger"],
};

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

  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const nodeName = (id: string) => nodes.find((node) => node.id === id)?.name || id;
  const seen = overview?.upgrader.last_seen_at ? new Date(overview.upgrader.last_seen_at).getTime() : 0;
  const upgraderOnline = Date.now() - seen < 30000;
  const selectedNodes = nodes.filter((node) => selected.has(node.id));
  const downgrade = !!confirm && selectedNodes.some((node) => isOlder(confirm.version, node.server_version));

  return <div>
    <div className="page-head">
      <div><h1 className="page-title">节点升级</h1></div>
      <div className="row">
        <label className={`btn file-button ${upload ? "disabled" : ""}`}>
          <IconUpload />{upload ? `上传 ${upload.version} ${upload.progress}%` : "上传节点镜像"}
          <input type="file" multiple accept=".tar,.sig" disabled={!!upload} onChange={(event) => void onFiles(event)} />
        </label>
        <button className="icon-btn" title="刷新" onClick={() => void load()}><IconRefresh /></button>
      </div>
    </div>
    {error && <p className="err">{error}</p>}
    {overview && !overview.upgrader.configured && <p className="resource-warning">控制面没有配置执行器令牌（AWB_UPGRADER_TOKEN），升级任务不会被执行。按 CP 部署手册部署 Node 升级执行器后再用。</p>}
    {overview?.upgrader.configured && !upgraderOnline && <p className="resource-warning">执行器{seen ? `最后在线 ${time(overview.upgrader.last_seen_at)}` : "还没连上控制面"}，发起的升级会一直排队，直到它上线。</p>}

    <section className="panel">
      <div className="resource-section-head"><div><h2>节点</h2><span>勾选要升级的节点。升级时这些节点会一起停服，正在跑的任务会中断</span></div></div>
      <div className="table-wrap"><table>
        <thead><tr><th /><th>节点</th><th>状态</th><th>当前版本</th><th>最后心跳</th></tr></thead>
        <tbody>{nodes.map((node) => {
          const status = nodeStatus(node);
          return <tr key={node.id}>
            <td><input type="checkbox" aria-label={`选择 ${node.name}`} checked={selected.has(node.id)} onChange={() => toggle(node.id)} /></td>
            <td><strong>{node.name}</strong> <span className="mono muted">{node.id}</span></td>
            <td><span className={`badge ${status.tone}`}>{status.label}</span></td>
            <td className="mono">{node.server_version || "未知"}</td>
            <td>{time(node.last_heartbeat_at)}</td>
          </tr>;
        })}{!nodes.length && <tr><td colSpan={5}><div className="empty">还没有节点</div></td></tr>}</tbody>
      </table></div>
    </section>

    <section className="panel">
      <div className="resource-section-head"><div><h2>节点镜像</h2><span>只接受发版私钥签过名的镜像包</span></div></div>
      <div className="table-wrap"><table>
        <thead><tr><th>版本</th><th>大小</th><th>SHA256</th><th>上传时间</th><th /></tr></thead>
        <tbody>{(overview?.images || []).map((image) => <tr key={image.version}>
          <td className="mono"><strong>{image.version}</strong></td>
          <td>{bytes(image.size)}</td>
          <td className="mono muted" title={image.sha256}>{image.sha256.slice(0, 12)}…</td>
          <td>{time(image.uploaded_at)}</td>
          <td className="row">
            <button type="button" disabled={active || !selected.size} onClick={() => setConfirm(image)}>升级到此版本</button>
            <button type="button" className="secondary" disabled={active && job?.version === image.version} onClick={() => void onDelete(image)}>删除</button>
          </td>
        </tr>)}{!overview?.images.length && <tr><td colSpan={5}><div className="empty">还没有上传节点镜像</div></td></tr>}</tbody>
      </table></div>
    </section>

    {job && <section className="panel">
      <div className="resource-section-head"><div>
        <h2>最近一次升级 <span className={`badge ${JOB_LABEL[job.status][1]}`}>{JOB_LABEL[job.status][0]}</span></h2>
        <span>{job.node_ids.map(nodeName).join("、")} → {job.version} · 发起于 {time(job.created_at)}{job.finished_at ? ` · 结束于 ${time(job.finished_at)}` : ""}</span>
      </div></div>
      {job.error && <p className="err">{job.error}</p>}
      {Object.keys(job.results).length > 0 && <p>{Object.entries(job.results).map(([id, result]) => <span key={id} className={`badge ${result === "succeeded" ? "ok" : "danger"}`}>{nodeName(id)} {result === "succeeded" ? "已升级" : "失败"}</span>)}</p>}
      <pre className="mono" style={{ maxHeight: "28rem", overflow: "auto", whiteSpace: "pre-wrap" }}>{log.jobId === job.id && log.text ? log.text : "暂无日志"}</pre>
    </section>}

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
  </div>;
}
