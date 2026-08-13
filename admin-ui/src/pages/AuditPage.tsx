import { useEffect, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";

export default function AuditPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<any[]>([]);
  const [action, setAction] = useState("");
  const [err, setErr] = useState("");

  const load = async () => {
    if (!token) return;
    const r = await rpc<{ events: any[] }>(token, "admin_audit_list", {
      limit: 100,
      action: action || undefined,
    });
    setRows(r.events || []);
  };

  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [token]);

  return (
    <div>
      <h2>审计</h2>
      <div className="row">
        <label>
          action 过滤
          <input value={action} onChange={(e) => setAction(e.target.value)} placeholder="admin_token_issue" />
        </label>
        <button onClick={() => load().catch((e) => setErr(e.message))}>刷新</button>
      </div>
      {err && <p className="err">{err}</p>}
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>时间</th>
            <th>动作</th>
            <th>操作者</th>
            <th>方法</th>
            <th>OK</th>
            <th>详情</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((e) => (
            <tr key={e.id}>
              <td>{e.id}</td>
              <td>{e.ts}</td>
              <td>{e.action}</td>
              <td>{e.actor}</td>
              <td>{e.method || "—"}</td>
              <td>{e.ok ? "✓" : "✗"}</td>
              <td className="muted" style={{ maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis" }}>
                {JSON.stringify(e.detail || {})}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
