import { FormEvent, useState } from "react";
import { createOperator, type ControlPlaneNode } from "../../api";
import Modal from "../../components/Modal";
import NodeSelect from "../../components/NodeSelect";
import { message } from "../operatorShared";

/** 新建账号。成功后把一次性初始密码交给父组件弹出；服务端没返回密码时也要回调，让父组件提示去重置。 */
export default function CreateOperatorModal({
  token,
  nodes,
  onClose,
  onCreated,
}: {
  token: string;
  nodes: ControlPlaneNode[];
  onClose: () => void;
  onCreated: (result: { id?: string; username: string; password: string }) => void;
}) {
  const [username, setUsername] = useState("");
  const [nodeId, setNodeId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const created = await createOperator(token, { username: username.trim(), node_id: nodeId });
      onCreated({
        id: created.operator?.id,
        username: created.operator?.username || username.trim(),
        password: created.password || created.initial_password || "",
      });
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      title="新建账号"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" form="create-operator-form" disabled={busy || !username.trim() || !nodeId}>
            {busy ? "创建中…" : "创建账号并生成密码"}
          </button>
        </>
      }
    >
      <form id="create-operator-form" onSubmit={submit}>
        <p className="muted">这里建的是真人账号。数字员工在团队空间里由成员创建，不在这里建。</p>
        <div className="form-section">
          <div className="form-section-title">账号信息</div>
          <label>
            账号
            <input autoFocus value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="off" placeholder="alice" />
          </label>
        </div>
        <div className="form-section">
          <div className="form-section-title">节点分配</div>
          <NodeSelect nodes={nodes} value={nodeId} onChange={setNodeId} required />
        </div>
        {error && <p className="err">{error}</p>}
      </form>
    </Modal>
  );
}
