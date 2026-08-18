import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  assignOperatorNode,
  deleteOperator,
  getOperator,
  listNodes,
  resetOperatorPassword,
  setOperatorActive,
  type ControlPlaneNode,
  type ControlPlaneOperator,
} from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import NodeSelect from "../components/NodeSelect";
import PasswordModal from "../components/PasswordModal";
import { IconBack, IconRefresh } from "../icons";

type ConfirmState = "reset" | "toggle-active" | "delete" | null;

export default function OperatorDetailPage() {
  const { name: userId = "" } = useParams();
  const { token } = useAuth();
  const navigate = useNavigate();
  const [operator, setOperator] = useState<ControlPlaneOperator | null>(null);
  const [nodes, setNodes] = useState<ControlPlaneNode[]>([]);
  const [homeNodeId, setHomeNodeId] = useState("");
  const [notice, setNotice] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [passwordModal, setPasswordModal] = useState<{ operator: string; password: string } | null>(null);

  const load = async () => {
    if (!token || !userId) return;
    setErr("");
    const [operatorRow, nodeRows] = await Promise.all([
      getOperator(token, userId),
      listNodes(token),
    ]);
    setOperator(operatorRow);
    setNodes(nodeRows);
    setHomeNodeId(operatorRow.home_node_id || "");
  };

  useEffect(() => {
    void load().catch((e: Error) => setErr(e.message));
  }, [token, userId]);

  const saveNodeAssignment = async () => {
    if (!token || !operator || !homeNodeId || homeNodeId === operator.home_node_id) return;
    setBusy(true);
    setErr("");
    setNotice("");
    try {
      await assignOperatorNode(token, operator.id, homeNodeId);
      setNotice("归属节点已更新。已有工作区和会话不会迁移，需另行处理原节点数据。");
      await load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setBusy(false);
    }
  };

  const resetPassword = async () => {
    if (!token || !operator) return;
    setConfirm(null);
    setBusy(true);
    setErr("");
    try {
      const result = await resetOperatorPassword(token, operator.id);
      const password = result.password || result.initial_password;
      if (password) setPasswordModal({ operator: operator.username, password });
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setBusy(false);
    }
  };

  const toggleActive = async () => {
    if (!token || !operator) return;
    setConfirm(null);
    setBusy(true);
    setErr("");
    try {
      await setOperatorActive(token, operator.id, !operator.active);
      await load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!token || !operator) return;
    setConfirm(null);
    setBusy(true);
    setErr("");
    try {
      await deleteOperator(token, operator.id);
      navigate("/operators");
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
      setBusy(false);
    }
  };

  if (!operator) {
    return <p className={err ? "err" : "muted"}>{err || "加载中…"}</p>;
  }

  const assignedNode = nodes.find((node) => node.id === operator.home_node_id);

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="page-crumb">
            <Link className="link" to="/operators">
              <IconBack />
              <span style={{ marginLeft: ".3rem" }}>账号列表</span>
            </Link>
          </p>
          <div style={{ display: "flex", alignItems: "center", gap: ".6rem", flexWrap: "wrap" }}>
            <h1 className="page-title">{operator.username}</h1>
            <span className={`badge ${operator.active ? "ok" : "neutral"}`}>
              {operator.active ? "启用" : "停用"}
            </span>
          </div>
        </div>
        <button className="secondary" onClick={() => load().catch((e: Error) => setErr(e.message))}>
          <IconRefresh />
          刷新
        </button>
      </div>
      {err && <p className="err">{err}</p>}

      <div className="panel">
        <h3>账号信息</h3>
        <dl className="node-facts">
          <div>
            <dt>账号</dt>
            <dd>{operator.username}</dd>
          </div>
          <div>
            <dt>用户 ID</dt>
            <dd className="mono">{operator.id}</dd>
          </div>
          <div>
            <dt>状态</dt>
            <dd>{operator.active ? "启用" : "停用"}</dd>
          </div>
          <div>
            <dt>归属节点</dt>
            <dd>{operator.home_node_name || assignedNode?.name || operator.home_node_id || "未分配"}</dd>
          </div>
          <div>
            <dt>创建时间</dt>
            <dd>{operator.created_at || "-"}</dd>
          </div>
          <div>
            <dt>更新时间</dt>
            <dd>{operator.updated_at || "-"}</dd>
          </div>
        </dl>
      </div>

      <div className="panel">
        <h3>归属节点</h3>
        <p className="resource-warning">
          调整归属只更新 <code>home_node_id</code>。不会迁移已有工作区和会话，保存前必须确认原节点数据的处理方式。
        </p>
        {notice && <p className="ok">{notice}</p>}
        <div className="node-assignment-form">
          <NodeSelect nodes={nodes} value={homeNodeId} onChange={setHomeNodeId} required disabled={busy} />
          <button
            type="button"
            onClick={saveNodeAssignment}
            disabled={busy || !homeNodeId || homeNodeId === operator.home_node_id}
          >
            {busy ? "保存中…" : "保存归属节点"}
          </button>
        </div>
      </div>

      <div className="panel">
        <h3>密码与状态</h3>
        <p className="muted">密码重置后只显示一次。停用账号后，用户不能登录 Control Plane。</p>
        <div className="row" style={{ marginTop: ".75rem" }}>
          <button type="button" onClick={() => setConfirm("reset")} disabled={busy}>
            重置密码
          </button>
          <button
            type="button"
            className={operator.active ? "danger" : ""}
            onClick={() => setConfirm("toggle-active")}
            disabled={busy}
          >
            {operator.active ? "停用账号" : "启用账号"}
          </button>
        </div>
      </div>

      <div className="panel danger-zone">
        <h3>删除账号</h3>
        <p className="muted">从 Control Plane 永久删除该账号及其登录状态。此操作不可恢复。</p>
        <button type="button" className="danger" onClick={() => setConfirm("delete")} disabled={busy}>
          永久删除账号
        </button>
      </div>

      <ConfirmDialog
        open={confirm === "reset"}
        title="重置账号密码"
        body={<p>将为 <b>{operator.username}</b> 生成新密码，旧密码立即失效。</p>}
        confirmLabel="确认重置"
        busy={busy}
        onConfirm={resetPassword}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === "toggle-active"}
        title={operator.active ? "停用账号" : "启用账号"}
        body={
          <p>
            {operator.active
              ? `停用后 ${operator.username} 将无法登录。`
              : `启用后 ${operator.username} 可重新登录其归属节点。`}
          </p>
        }
        confirmLabel={operator.active ? "确认停用" : "确认启用"}
        danger={operator.active}
        busy={busy}
        onConfirm={toggleActive}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === "delete"}
        title="永久删除账号"
        body={<p>此操作不可恢复。不会代替管理员迁移或清理执行节点上的工作区与会话。</p>}
        confirmLabel="永久删除"
        danger
        busy={busy}
        requiredInput={operator.username}
        inputLabel={`输入账号 ${operator.username} 以确认`}
        onConfirm={remove}
        onCancel={() => setConfirm(null)}
      />

      {passwordModal && (
        <PasswordModal
          operator={passwordModal.operator}
          password={passwordModal.password}
          onClose={() => setPasswordModal(null)}
        />
      )}
    </div>
  );
}
