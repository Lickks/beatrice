import { FormEvent, useState } from "react";
import { provisionLdapUsers, type ControlPlaneNode, type LdapDirectoryEntry, type LdapProvisionResult } from "../../api";
import Modal from "../../components/Modal";
import NodeSelect from "../../components/NodeSelect";
import { message } from "../operatorShared";
import { suggestUsername } from "./CreateOperatorModal";

/** 给勾选的一批域账号开号：同一个节点，账号名默认取域账号名、可逐个改。开完逐条列结果，失败的留在表里可以改了再开。 */
export default function BatchProvisionModal({
  token,
  nodes,
  entries,
  onClose,
  onDone,
}: {
  token: string;
  nodes: ControlPlaneNode[];
  entries: LdapDirectoryEntry[];
  onClose: () => void;
  /** 至少开成一个后关窗时回调，父组件刷新 */
  onDone: () => void;
}) {
  const [pending, setPending] = useState(entries);
  const [names, setNames] = useState<Record<string, string>>(() => Object.fromEntries(entries.map((e) => [e.ldap_username, suggestUsername(e.ldap_username)])));
  const [nodeId, setNodeId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [failed, setFailed] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<LdapProvisionResult[]>([]);

  const close = () => (created.length ? onDone() : onClose());

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { results } = await provisionLdapUsers(
        token,
        nodeId,
        pending.map((e) => ({ ldap_username: e.ldap_username, username: (names[e.ldap_username] || "").trim(), display_name: e.display_name })),
      );
      const ok = results.filter((r) => r.ok);
      setCreated((prev) => [...prev, ...ok]);
      setFailed(Object.fromEntries(results.filter((r) => !r.ok).map((r) => [r.ldap_username, r.error || "失败"])));
      setPending((prev) => prev.filter((e) => !ok.some((r) => r.ldap_username === e.ldap_username)));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const done = pending.length === 0;

  return (
    <Modal
      open
      title={`批量开号（${entries.length} 人）`}
      onClose={close}
      footer={
        done ? (
          <button type="button" onClick={close}>完成</button>
        ) : (
          <>
            <button type="button" className="secondary" onClick={close} disabled={busy}>{created.length ? "关闭" : "取消"}</button>
            <button type="submit" form="batch-provision-form" disabled={busy || !nodeId || pending.some((e) => !(names[e.ldap_username] || "").trim())}>
              {busy ? "开号中…" : `开号 ${pending.length} 人`}
            </button>
          </>
        )
      }
    >
      <form id="batch-provision-form" onSubmit={submit}>
        {created.length > 0 && <p className="muted">已开号 {created.length} 人，他们用域账号密码登录。{!done && "下面没开成的改一下再开。"}</p>}
        {!done && (
          <>
            <p className="muted">这批人放到同一个节点，用域账号密码登录，不生成本地密码。账号名默认取域账号名，可以改。</p>
            <div className="form-section">
              <div className="form-section-title">节点分配</div>
              <NodeSelect nodes={nodes} value={nodeId} onChange={setNodeId} required />
            </div>
            <div className="ltable">
              <table>
                <thead>
                  <tr>
                    <th>域账号</th>
                    <th>姓名</th>
                    <th>Beatrice 账号名</th>
                  </tr>
                </thead>
                <tbody>
                  {pending.map((e) => (
                    <tr key={e.ldap_username}>
                      <td className="mono">{e.ldap_username}</td>
                      <td>{e.display_name}</td>
                      <td>
                        <input
                          className="sinput mono"
                          aria-label={`${e.ldap_username} 的 Beatrice 账号名`}
                          value={names[e.ldap_username] || ""}
                          onChange={(ev) => setNames((m) => ({ ...m, [e.ldap_username]: ev.target.value }))}
                        />
                        {failed[e.ldap_username] && <p className="err">{failed[e.ldap_username]}</p>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {error && <p className="err">{error}</p>}
      </form>
    </Modal>
  );
}
