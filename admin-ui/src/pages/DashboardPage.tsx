import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { IconRefresh, IconSettings, IconUsers } from "../icons";

export default function DashboardPage() {
  const { token } = useAuth();
  const [stats, setStats] = useState<any>(null);
  const [recent, setRecent] = useState<any[]>([]);
  const [full, setFull] = useState<any[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [action, setAction] = useState("");
  const [err, setErr] = useState("");

  const loadRecent = async () => {
    if (!token) return;
    const a = await rpc<{ events: any[] }>(token, "admin_audit_list", { limit: 15 });
    setRecent(a.events || []);
  };

  const loadFull = async () => {
    if (!token) return;
    const a = await rpc<{ events: any[] }>(token, "admin_audit_list", {
      limit: 200,
      action: action || undefined,
    });
    setFull(a.events || []);
  };

  useEffect(() => {
    if (!token) return;
    (async () => {
      try {
        const s = await rpc(token, "admin_stats");
        setStats(s);
        await loadRecent();
      } catch (e: any) {
        setErr(e.message || String(e));
      }
    })();
  }, [token]);

  const toggleAll = async () => {
    const next = !showAll;
    setShowAll(next);
    if (next) await loadFull().catch((e: any) => setErr(e.message || String(e)));
  };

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

  const renderEvents = (rows: any[]) =>
    rows.length ? (
      rows.map((e) => (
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
      ))
    ) : (
      <tr>
        <td colSpan={4}>
          <div className="empty">暂无操作记录</div>
        </td>
      </tr>
    );

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">概览</h1>
          <p className="page-desc">平台整体运行状态与管理操作，审计日志已并入下方「最近操作」。</p>
        </div>
        <button
          className="secondary"
          onClick={() =>
            loadRecent()
              .catch((e: any) => setErr(e.message || String(e)))
          }
        >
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
          <div className="quick-desc">账号管理（建号、连接包、Token、隔离）与平台设置。</div>
        </div>
        <div className="row" style={{ gap: ".5rem" }}>
          <Link className="btn secondary" to="/operators">
            <IconUsers />
            账号管理
          </Link>
          <Link className="btn secondary" to="/settings">
            <IconSettings />
            平台设置
          </Link>
        </div>
      </div>

      <h3 className="section-title">最近操作</h3>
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
          <tbody>{renderEvents(recent)}</tbody>
        </table>
      </div>

      <div className="row" style={{ margin: ".75rem 0 .5rem" }}>
        <button className="secondary" onClick={toggleAll}>
          {showAll ? "收起全部审计" : "查看全部审计"}
        </button>
        {showAll && (
          <label style={{ flex: 1, minWidth: 220, maxWidth: 340 }}>
            action 过滤
            <input
              value={action}
              onChange={(e) => setAction(e.target.value)}
              placeholder="admin_token_issue"
              style={{ width: "100%" }}
            />
          </label>
        )}
        {showAll && (
          <button onClick={() => loadFull().catch((e: any) => setErr(e.message || String(e)))}>
            应用过滤
          </button>
        )}
      </div>
      {showAll && (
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
              {full.length ? (
                full.map((e) => (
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
                ))
              ) : (
                <tr>
                  <td colSpan={7}>
                    <div className="empty">无匹配的操作记录</div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
