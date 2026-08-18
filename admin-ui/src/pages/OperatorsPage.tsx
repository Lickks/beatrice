import { FormEvent, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  createOperator,
  listNodes,
  listOperators,
  type ControlPlaneNode,
  type ControlPlaneOperator,
} from "../api";
import { useAuth } from "../auth";
import Modal from "../components/Modal";
import NodeSelect from "../components/NodeSelect";
import { IconPlus, IconRefresh } from "../icons";

export default function OperatorsPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<ControlPlaneOperator[]>([]);
  const [nodes, setNodes] = useState<ControlPlaneNode[]>([]);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [homeNodeId, setHomeNodeId] = useState("");
  const [err, setErr] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);

  const load = async () => {
    if (!token) return;
    setErr("");
    const [operators, nodeRows] = await Promise.all([listOperators(token), listNodes(token)]);
    setRows(operators);
    setNodes(nodeRows);
  };

  useEffect(() => {
    void load().catch((e: Error) => setErr(e.message));
  }, [token]);

  const onCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    setCreateBusy(true);
    setErr("");
    try {
      await createOperator(token, {
        username: username.trim(),
        password,
        node_id: homeNodeId,
      });
      setUsername("");
      setPassword("");
      setHomeNodeId("");
      setCreateOpen(false);
      await load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setCreateBusy(false);
    }
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">账号</h1>
          <p className="page-desc">Control Plane 统一账号及其固定归属节点。</p>
        </div>
        <button className="secondary" onClick={() => load().catch((e: Error) => setErr(e.message))}>
          <IconRefresh />
          刷新
        </button>
      </div>
      {err && <p className="err">{err}</p>}

      <div className="stats">
        <div className="stat-chip">
          <span className="stat-n">{rows.length}</span>
          <span className="stat-l">账号</span>
        </div>
        <div className="stat-chip">
          <span className="stat-n">{rows.filter((operator) => operator.active).length}</span>
          <span className="stat-l">启用</span>
        </div>
        <div className="stat-chip">
          <span className="stat-n">{rows.filter((operator) => !operator.home_node_id).length}</span>
          <span className="stat-l">未分配节点</span>
        </div>
      </div>

      <div className="row" style={{ margin: ".9rem 0" }}>
        <button onClick={() => setCreateOpen(true)}>
          <IconPlus />
          新建账号
        </button>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>账号</th>
              <th>状态</th>
              <th>归属节点</th>
              <th>创建时间</th>
              <th>更新时间</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((operator) => {
              const node = nodes.find((item) => item.id === operator.home_node_id);
              return (
                <tr key={operator.id}>
                  <td>
                    <Link className="link" to={`/operators/${encodeURIComponent(operator.id)}`}>
                      {operator.username}
                    </Link>
                  </td>
                  <td>
                    <span className={`badge ${operator.active ? "ok" : "neutral"}`}>
                      {operator.active ? "启用" : "停用"}
                    </span>
                  </td>
                  <td>
                    {operator.home_node_id ? (
                      <Link className="link" to={`/nodes/${encodeURIComponent(operator.home_node_id)}`}>
                        {operator.home_node_name || node?.name || operator.home_node_id}
                      </Link>
                    ) : (
                      <span className="badge danger">未分配</span>
                    )}
                  </td>
                  <td className="muted">{operator.created_at || "-"}</td>
                  <td className="muted">{operator.updated_at || "-"}</td>
                </tr>
              );
            })}
            {!rows.length && (
              <tr>
                <td colSpan={5}>
                  <div className="empty">暂无账号。</div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={createOpen}
        title="新建账号"
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <button type="button" className="secondary" onClick={() => setCreateOpen(false)} disabled={createBusy}>
              取消
            </button>
            <button
              type="submit"
              form="create-operator-form"
              disabled={createBusy || !username.trim() || !password || !homeNodeId}
            >
              {createBusy ? "创建中…" : "创建账号"}
            </button>
          </>
        }
      >
        <form id="create-operator-form" onSubmit={onCreate}>
          <div className="form-section">
            <div className="form-section-title">登录信息</div>
            <div className="row">
              <label>
                账号
                <input
                  autoFocus
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  required
                  autoComplete="off"
                  placeholder="alice"
                />
              </label>
              <label>
                初始密码
                <input
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  autoComplete="new-password"
                />
              </label>
            </div>
          </div>
          <div className="form-section">
            <div className="form-section-title">节点分配</div>
            <NodeSelect nodes={nodes} value={homeNodeId} onChange={setHomeNodeId} required />
            <p className="muted" style={{ marginTop: ".5rem", maxWidth: 560 }}>
              必须显式指定归属节点。离线或维护状态只作警告，不阻止创建。
            </p>
          </div>
        </form>
      </Modal>
    </div>
  );
}
