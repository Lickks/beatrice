import { FormEvent, useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { getNode, rotateNodeCredential, updateNode, type ControlPlaneNode } from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import NodeCredentialModal from "../components/NodeCredentialModal";
import { nodeStatus } from "../components/NodeSelect";
import { IconBack, IconRefresh } from "../icons";

function number(value: unknown): number | null {
  const parsed = Number(value);
  return value === null || value === undefined || value === "" || !Number.isFinite(parsed) ? null : parsed;
}

function bytes(value: unknown): string {
  const parsed = number(value);
  if (parsed === null) return "不可用";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = Math.max(0, parsed);
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size.toFixed(unit > 1 && size < 10 ? 1 : 0)} ${units[unit]}`;
}

function percent(value: unknown): string {
  const parsed = number(value);
  return parsed === null ? "不可用" : `${parsed.toFixed(parsed >= 10 ? 0 : 1)}%`;
}

function time(value: unknown): string {
  if (typeof value !== "string" || !value) return "不可用";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString("zh-CN", { hour12: false });
}

function resource(node: ControlPlaneNode, key: string): unknown {
  return node.resource?.[key] ?? node[key];
}

export default function NodeDetailPage() {
  const { nodeId = "" } = useParams();
  const { token } = useAuth();
  const [node, setNode] = useState<ControlPlaneNode | null>(null);
  const [name, setName] = useState("");
  const [publicUrl, setPublicUrl] = useState("");
  const [maintenance, setMaintenance] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [credential, setCredential] = useState("");

  const load = useCallback(async () => {
    if (!token || !nodeId) return;
    try {
      const next = await getNode(token, nodeId);
      setNode(next);
      setName(next.name || "");
      setPublicUrl(next.public_url || "");
      setMaintenance(Boolean(next.maintenance || String(next.status).toLowerCase() === "maintenance"));
      setError("");
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    }
  }, [nodeId, token]);

  useEffect(() => { void load(); }, [load]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await updateNode(token, nodeId, { name: name.trim(), public_url: publicUrl.trim(), maintenance });
      setNotice("节点配置已保存");
      await load();
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    } finally {
      setBusy(false);
    }
  };

  const rotate = async () => {
    if (!token) return;
    setRotateOpen(false);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await rotateNodeCredential(token, nodeId);
      setCredential(result.credential);
      await load();
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    } finally {
      setBusy(false);
    }
  };

  if (!node) return <p className="muted">加载中… {error && <span className="err">{error}</span>}</p>;
  const status = nodeStatus(node);
  const memoryUsed = resource(node, "memory_used_bytes");
  const memoryTotal = resource(node, "memory_total_bytes");
  const diskUsed = resource(node, "disk_used_bytes");
  const diskTotal = resource(node, "disk_total_bytes");

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="page-crumb"><Link className="link" to="/nodes"><IconBack /><span style={{ marginLeft: ".3rem" }}>节点列表</span></Link></p>
          <div className="row"><h1 className="page-title">{node.name}</h1><span className={`badge ${status.tone}`}>{status.label}</span></div>
          <p className="page-desc mono">{node.id}</p>
        </div>
        <button className="secondary" onClick={() => void load()} disabled={busy}><IconRefresh />刷新</button>
      </div>
      {error && <p className="err">{error}</p>}
      {notice && <p className="ok">{notice}</p>}
      {status.warning && <p className="resource-warning">{status.warning}</p>}

      <div className="node-detail-grid">
        <section className="panel">
          <h3>节点信息</h3>
          <dl className="node-facts">
            <div><dt>状态</dt><dd>{status.label}</dd></div><div><dt>公开地址</dt><dd className="mono">{node.public_url || "不可用"}</dd></div>
            <div><dt>版本</dt><dd>{node.version || "不可用"}</dd></div><div><dt>账号</dt><dd>{number(node.users_count)?.toLocaleString("zh-CN") || 0}</dd></div>
            <div><dt>最后心跳</dt><dd>{time(node.last_heartbeat_at)}</dd></div><div><dt>凭证轮换</dt><dd>{time(node.credential_rotated_at)}</dd></div>
          </dl>
        </section>
        <section className="panel">
          <h3>资源快照</h3>
          <dl className="node-facts">
            <div><dt>CPU</dt><dd>{percent(resource(node, "cpu_percent"))}</dd></div>
            <div><dt>内存</dt><dd>{memoryUsed != null && memoryTotal != null ? `${bytes(memoryUsed)} / ${bytes(memoryTotal)}` : percent(resource(node, "memory_percent"))}</dd></div>
            <div><dt>磁盘</dt><dd>{diskUsed != null && diskTotal != null ? `${bytes(diskUsed)} / ${bytes(diskTotal)}` : percent(resource(node, "disk_percent"))}</dd></div>
            <div><dt>活跃会话</dt><dd>{number(resource(node, "active_sessions"))?.toLocaleString("zh-CN") ?? "不可用"}</dd></div>
            <div><dt>进程</dt><dd>{number(resource(node, "process_count"))?.toLocaleString("zh-CN") ?? "不可用"}</dd></div>
            <div><dt>采集时间</dt><dd>{time(resource(node, "collected_at"))}</dd></div>
          </dl>
        </section>
      </div>

      <form className="panel node-config" onSubmit={save}>
        <h3>节点配置</h3>
        <div className="row">
          <label>节点名称<input value={name} onChange={(event) => setName(event.target.value)} required /></label>
          <label>公开地址<input value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} placeholder="https://node.example.com" /></label>
        </div>
        <label className="node-maintenance"><input type="checkbox" checked={maintenance} onChange={(event) => setMaintenance(event.target.checked)} />维护状态</label>
        <p className="muted">维护状态用于提示和停止新分配，不会迁移或终止该节点上的已有账号、工作区和会话。</p>
        <div className="row"><button type="submit" disabled={busy || !name.trim()}>{busy ? "保存中…" : "保存配置"}</button></div>
      </form>

      <section className="panel danger-zone">
        <h3>轮换节点凭证</h3>
        <p className="muted">轮换后旧凭证失效。需要在执行节点更新新凭证，否则节点将无法继续注册和上报心跳。</p>
        <button type="button" className="danger" onClick={() => setRotateOpen(true)} disabled={busy}>轮换凭证</button>
      </section>

      <ConfirmDialog open={rotateOpen} title={`轮换 ${node.name} 的节点凭证？`} body={<p className="muted">旧凭证将立即失效，节点侧必须同步更新新凭证。</p>} confirmLabel="确认轮换" danger busy={busy} onConfirm={rotate} onCancel={() => setRotateOpen(false)} />
      {credential && (
        <NodeCredentialModal title="节点凭证已轮换" credential={credential} onClose={() => setCredential("")} />
      )}
    </div>
  );
}
