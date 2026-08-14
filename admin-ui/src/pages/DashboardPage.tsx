import { useEffect, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { IconRefresh } from "../icons";

export default function DashboardPage() {
  const { token } = useAuth();
  const [stats, setStats] = useState<any>(null);
  const [events, setEvents] = useState<any[]>([]);
  const [err, setErr] = useState("");

  const load = async () => {
    if (!token) return;
    const s = await rpc(token, "admin_stats");
    setStats(s);
    const a = await rpc<{ events: any[] }>(token, "admin_audit_list", { limit: 15 });
    setEvents(a.events || []);
  };

  useEffect(() => {
    if (!token) return;
    load().catch((e: any) => setErr(e.message || String(e)));
  }, [token]);

  const cards = stats
    ? [
        ["账号", stats.operators_total],
        ["启用", stats.operators_active],
        ["有效 Token", stats.tokens_active],
        ["工作区", stats.workspaces_total],
        ["会话", stats.sessions_total],
        ["运行中", stats.sessions_running],
        ["24h Turn", stats.turns_24h],
        ["待领连接包", stats.claims_open],
      ]
    : [];

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">概览</h1>
          <p className="page-desc">平台整体运行数据。</p>
        </div>
        <button className="secondary" onClick={() => load().catch((e: any) => setErr(e.message || String(e)))}>
          <IconRefresh />
          刷新
        </button>
      </div>
      {err && <p className="err">{err}</p>}
      <div className="cards">
        {cards.map(([l, n]) => (
          <div className="card" key={String(l)}>
            <div className="n">{n}</div>
            <div className="l">{l}</div>
          </div>
        ))}
      </div>
      <h3 style={{ fontSize: "14px", color: "var(--text-strong)", margin: "0 0 .5rem" }}>最近审计</h3>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>时间</th>
              <th>动作</th>
              <th>操作者</th>
              <th>结果</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => (
              <tr key={e.id}>
                <td className="muted">{e.ts}</td>
                <td className="mono">{e.action}</td>
                <td>{e.actor}</td>
                <td>
                  {e.ok ? (
                    <span className="badge ok">成功</span>
                  ) : (
                    <span className="badge danger">失败</span>
                  )}
                </td>
              </tr>
            ))}
            {!events.length && (
              <tr>
                <td colSpan={4}>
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
