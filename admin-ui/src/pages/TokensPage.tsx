import { useEffect, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";

export default function TokensPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<any[]>([]);
  const [err, setErr] = useState("");

  const load = async () => {
    if (!token) return;
    const r = await rpc<{ tokens: any[] }>(token, "admin_token_list");
    setRows(r.tokens || []);
  };

  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [token]);

  const revoke = async (id: string) => {
    if (!token || !confirm(`吊销 ${id}？`)) return;
    await rpc(token, "admin_token_revoke", { token_id: id });
    await load();
  };

  return (
    <div>
      <h2>Token</h2>
      {err && <p className="err">{err}</p>}
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Operator</th>
            <th>标签</th>
            <th>创建</th>
            <th>最近使用</th>
            <th>状态</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => (
            <tr key={t.id}>
              <td>{t.id}</td>
              <td>{t.operator}</td>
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
    </div>
  );
}
