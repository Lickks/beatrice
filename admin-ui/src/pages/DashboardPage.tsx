import { useEffect, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";

export default function DashboardPage() {
  const { token } = useAuth();
  const [stats, setStats] = useState<any>(null);
  const [events, setEvents] = useState<any[]>([]);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!token) return;
    (async () => {
      try {
        const s = await rpc(token, "admin_stats");
        setStats(s);
        const a = await rpc<{ events: any[] }>(token, "admin_audit_list", { limit: 15 });
        setEvents(a.events || []);
      } catch (e: any) {
        setErr(e.message || String(e));
      }
    })();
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
      <h2>概览</h2>
      {err && <p className="err">{err}</p>}
      <div className="cards">
        {cards.map(([l, n]) => (
          <div className="card" key={String(l)}>
            <div className="n">{n}</div>
            <div className="l">{l}</div>
          </div>
        ))}
      </div>
      <h3>最近审计</h3>
      <table>
        <thead>
          <tr>
            <th>时间</th>
            <th>动作</th>
            <th>操作者</th>
            <th>OK</th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.id}>
              <td>{e.ts}</td>
              <td>{e.action}</td>
              <td>{e.actor}</td>
              <td>{e.ok ? "✓" : "✗"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
