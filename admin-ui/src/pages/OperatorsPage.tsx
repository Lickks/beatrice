import { FormEvent, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import PackModal from "../components/PackModal";
import { IconPlus, IconRefresh } from "../icons";

export default function OperatorsPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<any[]>([]);
  const [name, setName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [defaultWs, setDefaultWs] = useState(true);
  const [createOsUser, setCreateOsUser] = useState(true);
  const [isolationMode, setIsolationMode] = useState("os_user");
  const [serverUrl, setServerUrl] = useState("");
  const [err, setErr] = useState("");
  const [pack, setPack] = useState<any | null>(null);

  const load = async () => {
    if (!token) return;
    const r = await rpc<{ operators: any[] }>(token, "admin_operator_list");
    setRows(r.operators || []);
  };

  useEffect(() => {
    if (!token) return;
    (async () => {
      try {
        const info = await rpc<{ public_base_url: string }>(token, "admin_public_base_url");
        setServerUrl(info.public_base_url || "http://127.0.0.1:8788");
        try {
          const plat = await rpc<any>(token, "admin_platform_settings_get");
          if (plat?.isolation?.default_mode) setIsolationMode(plat.isolation.default_mode);
        } catch {
          /* keep default */
        }
        await load();
      } catch (e: any) {
        setErr(e.message);
      }
    })();
  }, [token]);

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setErr("");
    try {
      // 创建账号默认绑定签发连接包（服务端 issue_connection_pack=true）。
      const created = await rpc<any>(token, "admin_operator_create", {
        name: name.trim(),
        display_name: displayName.trim() || name.trim(),
        create_default_workspace: defaultWs,
        create_unix_user: createOsUser,
        isolation_mode: isolationMode,
        issue_connection_pack: true,
        server_url: serverUrl.trim() || undefined,
      });
      if (created?.connection_pack) {
        setPack(created.connection_pack);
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
      <div className="page-head">
        <div>
          <h1 className="page-title">账号</h1>
          <p className="page-desc">
            建号即签发一个连接包。之后可在账号详情随时查看 JSON；换包用「重新生成」。
          </p>
        </div>
        <button className="secondary" onClick={() => load().catch((e) => setErr(e.message))}>
          <IconRefresh />
          刷新
        </button>
      </div>
      {err && <p className="err">{err}</p>}

      {/* 顶部统计条：直接从列表聚合，不额外请求 */}
      <div className="stats">
        <div className="stat-chip">
          <span className="stat-n">{rows.length}</span>
          <span className="stat-l">账号</span>
        </div>
        <div className="stat-chip">
          <span className="stat-n">{rows.filter((o) => o.active).length}</span>
          <span className="stat-l">启用</span>
        </div>
        <div className="stat-chip">
          <span className="stat-n">{rows.reduce((s, o) => s + (o.tokens_active || 0), 0)}</span>
          <span className="stat-l">有效 Token</span>
        </div>
        <div className="stat-chip">
          <span className="stat-n">{rows.reduce((s, o) => s + (o.workspaces || 0), 0)}</span>
          <span className="stat-l">工作区</span>
        </div>
        <div className="stat-chip">
          <span className="stat-n">{rows.reduce((s, o) => s + (o.sessions || 0), 0)}</span>
          <span className="stat-l">会话</span>
        </div>
      </div>

      <div className="panel">
        <h3>创建 Operator</h3>
        <form onSubmit={onCreate}>
          <div className="row">
            <label>
              名称
              <input value={name} onChange={(e) => setName(e.target.value)} required placeholder="alice" />
            </label>
            <label>
              显示名
              <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Alice" />
            </label>
            <label style={{ flexDirection: "row", alignItems: "center", gap: ".45rem" }}>
              <input type="checkbox" checked={defaultWs} onChange={(e) => setDefaultWs(e.target.checked)} />
              默认 workspace
            </label>
            <label style={{ flexDirection: "row", alignItems: "center", gap: ".45rem" }}>
              <input type="checkbox" checked={createOsUser} onChange={(e) => setCreateOsUser(e.target.checked)} />
              Linux 隔离用户
            </label>
            <label>
              隔离模式
              <select value={isolationMode} onChange={(e) => setIsolationMode(e.target.value)}>
                <option value="off">off — 不隔离</option>
                <option value="os_user">os_user — Linux 用户</option>
                <option value="os_user_sandbox">os_user_sandbox — 用户 + bwrap</option>
              </select>
            </label>
          </div>
          <div className="row" style={{ marginTop: ".75rem" }}>
            <label style={{ flex: 1, minWidth: 280 }}>
              连接包 server_url（创建时写入，发给别人时不要用错地址）
              <input
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder="http://host:8788"
                style={{ width: "100%" }}
              />
            </label>
          </div>
          {serverUrl && (
            <p className="muted" style={{ marginTop: ".5rem" }}>
              预览：对方将连接 <code>{serverUrl.replace(/\/$/, "")}</code> · 创建后自动弹出连接包
            </p>
          )}
          <div className="row" style={{ marginTop: ".85rem" }}>
            <button type="submit">
              <IconPlus />
              创建并签发连接包
            </button>
          </div>
        </form>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>名称</th>
              <th>显示名</th>
              <th>状态</th>
              <th>隔离</th>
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
                  <Link className="link" to={`/operators/${encodeURIComponent(o.name)}`}>
                    {o.name}
                  </Link>
                </td>
                <td>{o.display_name}</td>
                <td>
                  {o.active ? (
                    <span className="badge ok">启用</span>
                  ) : (
                    <span className="badge neutral">停用</span>
                  )}
                </td>
                <td>
                  {o.isolation_mode === "off" ? (
                    <span className="faint">未隔离</span>
                  ) : (
                    <span className="muted">
                      {o.isolation_mode}
                      {o.unix_user ? ` · ${o.unix_user}(${o.unix_uid ?? "?"})` : ""}
                      {o.lifecycle !== "active" ? ` · ${o.lifecycle}` : ""}
                    </span>
                  )}
                </td>
                <td className="mono">{o.tokens_active}</td>
                <td>{o.workspaces}</td>
                <td>{o.sessions}</td>
                <td className="muted">{o.created_at}</td>
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td colSpan={8}>
                  <div className="empty">暂无 Operator，用上方表单创建第一个。</div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {pack && <PackModal pack={pack} onClose={() => setPack(null)} />}
    </div>
  );
}
