import { useEffect, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";

export default function SessionsPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<any[]>([]);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!token) return;
    rpc<{ sessions: any[] }>(token, "admin_session_list")
      .then((r) => setRows(r.sessions || []))
      .catch((e) => setErr(e.message));
  }, [token]);

  return (
    <div>
      <h2>会话</h2>
      {err && <p className="err">{err}</p>}
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Operator</th>
            <th>标题</th>
            <th>Claude 会话</th>
            <th>工作区</th>
            <th>状态</th>
            <th>更新</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.id}>
              <td>{s.id}</td>
              <td>{s.operator}</td>
              <td>{s.title}</td>
              <td className="muted" style={{ fontFamily: "monospace", fontSize: 12 }}>
                {s.resume_id || "—"}
              </td>
              <td>{s.workspace_name}</td>
              <td>{s.status}</td>
              <td>{s.updated_at}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
