import { useEffect, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { IconRefresh } from "../icons";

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
      <div className="page-head">
        <div>
          <h1 className="page-title">审计</h1>
          <p className="page-desc">管理端全部管理动作的审计轨迹，按 action 过滤。</p>
        </div>
        <button className="secondary" onClick={() => load().catch((e) => setErr(e.message))}>
          <IconRefresh />
          刷新
        </button>
      </div>
      {err && <p className="err">{err}</p>}
      <div className="row" style={{ margin: "0 0 .75rem" }}>
        <label style={{ flex: 1, minWidth: 240, maxWidth: 340 }}>
          action 过滤
          <input
            value={action}
            onChange={(e) => setAction(e.target.value)}
            placeholder="admin_token_issue"
            style={{ width: "100%" }}
          />
        </label>
        <button onClick={() => load().catch((e) => setErr(e.message))}>应用过滤</button>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>ID</th>
              <th>时间</th>
              <th>动作</th>
              <th>操作者</th>
              <th>方法</th>
              <th>结果</th>
              <th>详情</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id}>
                <td className="mono">{e.id}</td>
                <td className="muted">{e.ts}</td>
                <td className="mono">{e.action}</td>
                <td>{e.actor}</td>
                <td className="muted">{e.method || "—"}</td>
                <td>
                  {e.ok ? (
                    <span className="badge ok">成功</span>
                  ) : (
                    <span className="badge danger">失败</span>
                  )}
                </td>
                <td
                  className="muted mono"
                  style={{ maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis" }}
                >
                  {JSON.stringify(e.detail || {})}
                </td>
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td colSpan={7}>
                  <div className="empty">暂无审计事件</div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
