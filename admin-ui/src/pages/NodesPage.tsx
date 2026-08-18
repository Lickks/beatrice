import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { createNode, listNodes, type ControlPlaneNode } from "../api";
import { useAuth } from "../auth";
import Modal from "../components/Modal";
import NodeCredentialModal from "../components/NodeCredentialModal";
import { nodeStatus } from "../components/NodeSelect";
import { IconPlus, IconRefresh } from "../icons";

function number(value: unknown): number | null {
  const parsed = Number(value);
  return value === null || value === undefined || value === "" || !Number.isFinite(parsed) ? null : parsed;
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

export default function NodesPage() {
  const { token } = useAuth();
  const [nodes, setNodes] = useState<ControlPlaneNode[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [name, setName] = useState("");
  const [publicUrl, setPublicUrl] = useState("");
  const [maintenance, setMaintenance] = useState(false);
  const [credential, setCredential] = useState("");

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      setNodes(await listNodes(token));
      setError("");
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => { void load(); }, [load]);

  const onCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    setCreateBusy(true);
    setError("");
    try {
      const result = await createNode(token, {
        name: name.trim(),
        public_url: publicUrl.trim(),
        maintenance,
      });
      setName("");
      setPublicUrl("");
      setMaintenance(false);
      setCreateOpen(false);
      setCredential(result.credential);
      await load();
    } catch (reason: any) {
      setError(reason?.message || String(reason));
    } finally {
      setCreateBusy(false);
    }
  };

  const summary = useMemo(() => ({
    online: nodes.filter((node) => nodeStatus(node).tone === "ok").length,
    warning: nodes.filter((node) => nodeStatus(node).tone === "warn").length,
    offline: nodes.filter((node) => nodeStatus(node).tone === "danger").length,
    users: nodes.reduce((total, node) => total + (number(node.users_count) || 0), 0),
    sessions: nodes.reduce((total, node) => total + (number(resource(node, "active_sessions")) || 0), 0),
  }), [nodes]);

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">节点</h1>
          <p className="page-desc">统一查看执行节点状态、用户归属与资源汇总；选择节点进入单节点管理。</p>
        </div>
        <div className="row">
          <button type="button" onClick={() => setCreateOpen(true)}><IconPlus />新建节点</button>
          <button className="secondary" onClick={() => void load()} disabled={loading}><IconRefresh />{loading ? "刷新中…" : "刷新"}</button>
        </div>
      </div>
      {error && <p className="err">节点操作失败：{error}</p>}

      <div className="stats">
        <div className="stat-chip"><span className="stat-n">{nodes.length}</span><span className="stat-l">节点</span></div>
        <div className="stat-chip"><span className="stat-n">{summary.online}</span><span className="stat-l">在线</span></div>
        <div className="stat-chip"><span className="stat-n">{summary.warning}</span><span className="stat-l">维护 / 异常</span></div>
        <div className="stat-chip"><span className="stat-n">{summary.offline}</span><span className="stat-l">离线</span></div>
        <div className="stat-chip"><span className="stat-n">{summary.users}</span><span className="stat-l">账号</span></div>
        <div className="stat-chip"><span className="stat-n">{summary.sessions}</span><span className="stat-l">活跃会话</span></div>
      </div>

      <div className="table-wrap node-table-wrap">
        <table className="node-table">
          <thead><tr><th>节点</th><th>状态</th><th>地址</th><th>版本</th><th>账号</th><th>活跃会话</th><th>CPU</th><th>内存</th><th>磁盘</th><th>最后心跳</th></tr></thead>
          <tbody>
            {nodes.map((node) => {
              const status = nodeStatus(node);
              return (
                <tr key={node.id}>
                  <td><Link className="link" to={`/nodes/${encodeURIComponent(node.id)}`}>{node.name}</Link><span className="resource-sub">{node.id}</span></td>
                  <td><span className={`badge ${status.tone}`}>{status.label}</span></td>
                  <td className="muted mono">{node.public_url || "不可用"}</td>
                  <td>{node.version || "不可用"}</td>
                  <td>{number(node.users_count)?.toLocaleString("zh-CN") || 0}</td>
                  <td>{number(resource(node, "active_sessions"))?.toLocaleString("zh-CN") ?? "不可用"}</td>
                  <td>{percent(resource(node, "cpu_percent"))}</td>
                  <td>{percent(resource(node, "memory_percent"))}</td>
                  <td>{percent(resource(node, "disk_percent"))}</td>
                  <td className="muted">{time(node.last_heartbeat_at)}</td>
                </tr>
              );
            })}
            {!nodes.length && <tr><td colSpan={10}><div className="empty">{loading ? "正在加载节点…" : "暂无节点"}</div></td></tr>}
          </tbody>
        </table>
      </div>

      <Modal
        open={createOpen}
        title="新建节点"
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <button type="button" className="secondary" onClick={() => setCreateOpen(false)} disabled={createBusy}>取消</button>
            <button type="submit" form="create-node-form" disabled={createBusy || !name.trim() || !publicUrl.trim()}>
              {createBusy ? "创建中…" : "创建节点"}
            </button>
          </>
        }
      >
        <form id="create-node-form" onSubmit={onCreate}>
          <div className="form-section">
            <div className="row">
              <label>节点名称<input autoFocus value={name} onChange={(event) => setName(event.target.value)} required autoComplete="off" /></label>
              <label>公开地址<input value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} required placeholder="https://node.example.com" /></label>
            </div>
          </div>
          <label className="node-maintenance">
            <input type="checkbox" checked={maintenance} onChange={(event) => setMaintenance(event.target.checked)} />
            维护状态
          </label>
        </form>
      </Modal>

      {credential && (
        <NodeCredentialModal title="节点创建成功" credential={credential} onClose={() => setCredential("")} />
      )}
    </div>
  );
}
