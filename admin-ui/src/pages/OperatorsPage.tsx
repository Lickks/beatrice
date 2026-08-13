import { FormEvent, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import PackModal from "../components/PackModal";

export default function OperatorsPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<any[]>([]);
  const [name, setName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [defaultWs, setDefaultWs] = useState(true);
  const [issuePack, setIssuePack] = useState(true);
  const [err, setErr] = useState("");
  const [pack, setPack] = useState<any | null>(null);

  const load = async () => {
    if (!token) return;
    const r = await rpc<{ operators: any[] }>(token, "admin_operator_list");
    setRows(r.operators || []);
  };

  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [token]);

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setErr("");
    try {
      await rpc(token, "admin_operator_create", {
        name: name.trim(),
        display_name: displayName.trim() || name.trim(),
        create_default_workspace: defaultWs,
      });
      if (issuePack) {
        const p = await rpc(token, "admin_token_issue", {
          operator: name.trim(),
          label: "initial",
          with_claim: true,
        });
        setPack(p);
      }
      setName("");
      setDisplayName("");
      await load();
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    }
  };

  return (
    <div>
      <h2>账号</h2>
      <div className="panel">
        <h3>创建 Operator</h3>
        <form onSubmit={onCreate} className="row">
          <label>
            名称
            <input value={name} onChange={(e) => setName(e.target.value)} required />
          </label>
          <label>
            显示名
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </label>
          <label style={{ flexDirection: "row", alignItems: "center", gap: ".4rem" }}>
            <input type="checkbox" checked={defaultWs} onChange={(e) => setDefaultWs(e.target.checked)} />
            默认 workspace
          </label>
          <label style={{ flexDirection: "row", alignItems: "center", gap: ".4rem" }}>
            <input type="checkbox" checked={issuePack} onChange={(e) => setIssuePack(e.target.checked)} />
            立即签发连接包
          </label>
          <button type="submit">创建</button>
        </form>
        {err && <p className="err">{err}</p>}
      </div>
      <table>
        <thead>
          <tr>
            <th>名称</th>
            <th>显示名</th>
            <th>状态</th>
            <th>Token</th>
            <th>工作区</th>
            <th>会话</th>
            <th>创建时间</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((o) => (
            <tr key={o.id}>
              <td>
                <Link to={`/operators/${encodeURIComponent(o.name)}`}>{o.name}</Link>
              </td>
              <td>{o.display_name}</td>
              <td>{o.active ? "启用" : "停用"}</td>
              <td>{o.tokens_active}</td>
              <td>{o.workspaces}</td>
              <td>{o.sessions}</td>
              <td>{o.created_at}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {pack && <PackModal pack={pack} onClose={() => setPack(null)} />}
    </div>
  );
}
