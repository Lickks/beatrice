import { FormEvent, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import PackModal from "../components/PackModal";

export default function OperatorDetailPage() {
  const { name = "" } = useParams();
  const { token } = useAuth();
  const [op, setOp] = useState<any>(null);
  const [displayName, setDisplayName] = useState("");
  const [wsName, setWsName] = useState("");
  const [err, setErr] = useState("");
  const [pack, setPack] = useState<any | null>(null);
  const [tab, setTab] = useState<"tokens" | "ws" | "sess">("tokens");

  const load = async () => {
    if (!token || !name) return;
    const r = await rpc(token, "admin_operator_get", { name });
    setOp(r);
    setDisplayName(r.display_name || "");
  };

  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [token, name]);

  if (!op) return <p className="muted">加载中… {err && <span className="err">{err}</span>}</p>;

  const saveName = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    try {
      await rpc(token, "admin_operator_update", { name, display_name: displayName });
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    }
  };

  const toggleActive = async () => {
    if (!token) return;
    try {
      await rpc(token, "admin_operator_set_active", { name, active: !op.active });
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    }
  };

  const issue = async () => {
    if (!token) return;
    try {
      const p = await rpc(token, "admin_token_issue", {
        operator: name,
        label: "admin-ui",
        with_claim: true,
      });
      setPack(p);
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    }
  };

  const revoke = async (tokenId: string) => {
    if (!token) return;
    if (!confirm(`吊销 ${tokenId}？`)) return;
    await rpc(token, "admin_token_revoke", { token_id: tokenId });
    await load();
  };

  const createWs = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    try {
      await rpc(token, "admin_workspace_create", { operator: name, name: wsName.trim() });
      setWsName("");
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    }
  };

  return (
    <div>
      <p>
        <Link to="/operators">← 账号列表</Link>
      </p>
      <h2>
        {op.name} <span className="muted">({op.active ? "启用" : "停用"})</span>
      </h2>
      {err && <p className="err">{err}</p>}
      <div className="panel">
        <form className="row" onSubmit={saveName}>
          <label>
            显示名
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </label>
          <button type="submit">保存</button>
          <button type="button" className={op.active ? "danger" : "secondary"} onClick={toggleActive}>
            {op.active ? "停用账号" : "启用账号"}
          </button>
          <button type="button" onClick={issue}>
            签发连接包
          </button>
        </form>
        <p className="muted">Personal Root: {op.personal_root}</p>
      </div>

      <div className="tabs">
        <button className={tab === "tokens" ? "on" : ""} onClick={() => setTab("tokens")}>
          Token
        </button>
        <button className={tab === "ws" ? "on" : ""} onClick={() => setTab("ws")}>
          工作区
        </button>
        <button className={tab === "sess" ? "on" : ""} onClick={() => setTab("sess")}>
          会话
        </button>
      </div>

      {tab === "tokens" && (
        <table>
          <thead>
            <tr>
              <th>ID</th>
              <th>标签</th>
              <th>创建</th>
              <th>最近使用</th>
              <th>状态</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(op.tokens || []).map((t: any) => (
              <tr key={t.id}>
                <td>{t.id}</td>
                <td>{t.label}</td>
                <td>{t.created_at}</td>
                <td>{t.last_used_at || "—"}</td>
                <td>{t.revoked_at ? "已吊销" : "有效"}</td>
                <td>
                  {!t.revoked_at && (
                    <button className="danger" onClick={() => revoke(t.id)}>
                      吊销
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {tab === "ws" && (
        <>
          <form className="row" onSubmit={createWs} style={{ marginBottom: "1rem" }}>
            <label>
              新工作区名
              <input value={wsName} onChange={(e) => setWsName(e.target.value)} required />
            </label>
            <button type="submit">代建</button>
          </form>
          <table>
            <thead>
              <tr>
                <th>名称</th>
                <th>路径</th>
                <th>创建</th>
              </tr>
            </thead>
            <tbody>
              {(op.workspaces || []).map((w: any) => (
                <tr key={w.id}>
                  <td>{w.name}</td>
                  <td className="muted">{w.path}</td>
                  <td>{w.created_at}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {tab === "sess" && (
        <table>
          <thead>
            <tr>
              <th>ID</th>
              <th>标题</th>
              <th>工作区</th>
              <th>状态</th>
              <th>更新</th>
            </tr>
          </thead>
          <tbody>
            {(op.sessions || []).map((s: any) => (
              <tr key={s.id}>
                <td>{s.id}</td>
                <td>{s.title}</td>
                <td>{s.workspace_name}</td>
                <td>{s.status}</td>
                <td>{s.updated_at}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {pack && <PackModal pack={pack} onClose={() => setPack(null)} />}
    </div>
  );
}
