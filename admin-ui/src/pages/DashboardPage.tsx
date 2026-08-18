import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { IconRefresh, IconServer, IconSettings, IconUsers } from "../icons";

export default function DashboardPage() {
  const { token } = useAuth();
  const [stats, setStats] = useState<any>(null);
  const [err, setErr] = useState("");

  const load = async () => {
    if (!token) return;
    const s = await rpc(token, "admin_stats");
    setStats(s);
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
      ]
    : [];

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">概览</h1>
          <p className="page-desc">平台整体运行状态。</p>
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

      <div className="panel quick-panel">
        <div>
          <div className="quick-title">快捷入口</div>
          <div className="quick-desc">账号管理、服务器资源监控与平台设置。</div>
        </div>
        <div className="row" style={{ gap: ".5rem" }}>
          <Link className="btn secondary" to="/operators">
            <IconUsers />
            账号管理
          </Link>
          <Link className="btn secondary" to="/resources">
            <IconServer />
            服务器资源
          </Link>
          <Link className="btn secondary" to="/settings">
            <IconSettings />
            平台设置
          </Link>
        </div>
      </div>
    </div>
  );
}
