import { useEffect, useState } from "react";
import { adminGet, adminPost } from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";

export default function ProcessesPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<any[]>([]);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [confirmReap, setConfirmReap] = useState(false);

  const load = async () => {
    if (!token) return;
    const r = await adminGet(token, "/admin/processes");
    setRows(r.processes || []);
  };

  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [token]);

  const doReap = async () => {
    if (!token) return;
    setConfirmReap(false);
    try {
      const r = await adminPost(token, "/admin/reap");
      setMsg(`reaped: ${(r.reaped || []).length}`);
      await load();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  return (
    <div>
      <h2>进程</h2>
      <div className="row">
        <button onClick={() => load().catch((e) => setErr(e.message))}>刷新</button>
        <button className="danger" onClick={() => setConfirmReap(true)}>
          Reap
        </button>
      </div>
      {msg && <p className="ok">{msg}</p>}
      {err && <p className="err">{err}</p>}
      <table>
        <thead>
          <tr>
            <th>PID</th>
            <th>信息</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p, i) => (
            <tr key={i}>
              <td>{p.pid ?? p.id ?? "—"}</td>
              <td className="muted">{JSON.stringify(p)}</td>
            </tr>
          ))}
          {!rows.length && (
            <tr>
              <td colSpan={2} className="muted">
                当前无登记进程
              </td>
            </tr>
          )}
        </tbody>
      </table>

      <ConfirmDialog
        open={confirmReap}
        title="强制回收所有已登记存活进程？"
        body={<p className="muted">所有登记中的会话进程会被终止并清理。</p>}
        confirmLabel="强制回收"
        danger
        onConfirm={doReap}
        onCancel={() => setConfirmReap(false)}
      />
    </div>
  );
}
