import { FormEvent, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import Modal from "../components/Modal";
import PasswordModal from "../components/PasswordModal";
import { IconPlus, IconRefresh } from "../icons";

export default function OperatorsPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<any[]>([]);
  const [name, setName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [isolationMode, setIsolationMode] = useState("os_user_sandbox");
  const [err, setErr] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [passwordModal, setPasswordModal] = useState<{ operator: string; password: string } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);

  const load = async () => {
    if (!token) return;
    const r = await rpc<{ operators: any[] }>(token, "admin_operator_list");
    setRows(r.operators || []);
  };

  useEffect(() => {
    if (!token) return;
    void load().catch((e) => setErr(e.message));
    void (async () => {
      try {
        const info = await rpc<{ isolation_default_mode?: string; public_base_url?: string }>(
          token,
          "admin_public_base_url"
        );
        if (info.isolation_default_mode) setIsolationMode(info.isolation_default_mode);
        if (info.public_base_url) setServerUrl(info.public_base_url);
      } catch {
        /* 表单默认值失败不影响列表 */
      }
    })();
  }, [token]);

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setErr("");
    setCreateBusy(true);
    try {
      // 建号即生成一次性初始密码（系统生成，只显示这一次），用户凭账号密码登录桌面端。
      const created = await rpc<any>(token, "admin_operator_create", {
        name: name.trim(),
        display_name: displayName.trim() || name.trim(),
        create_default_workspace: true,
        isolation_mode: isolationMode,
      });
      if (created?.initial_password) {
        setPasswordModal({
          operator: created.name || name.trim(),
          password: created.initial_password,
        });
      }
      setName("");
      setDisplayName("");
      setCreateOpen(false);
      await load();
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setCreateBusy(false);
    }
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">账号</h1>
          <p className="page-desc">
            建号即生成一次性初始密码。用户凭账号 + 密码登录桌面端；忘记密码可在账号详情重置。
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

      <div className="row" style={{ margin: ".9rem 0" }}>
        <button onClick={() => setCreateOpen(true)}>
          <IconPlus />
          新建账号
        </button>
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
      <Modal
        open={createOpen}
        title="新建账号"
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <button type="button" className="secondary" onClick={() => setCreateOpen(false)} disabled={createBusy}>
              取消
            </button>
            <button type="submit" form="create-operator-form" disabled={createBusy || !name.trim()}>
              {createBusy ? "创建中…" : "创建账号（生成初始密码）"}
            </button>
          </>
        }
      >
        <form id="create-operator-form" onSubmit={onCreate}>
          <div className="form-section">
            <div className="form-section-title">账号</div>
            <div className="row">
              <label>
                名称
                <input
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  placeholder="alice"
                />
              </label>
              <label>
                显示名
                <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Alice" />
              </label>
            </div>
          </div>
          <div className="form-section">
            <div className="form-section-title">隔离</div>
            <label>
              隔离模式
              <select value={isolationMode} onChange={(e) => setIsolationMode(e.target.value)}>
                <option value="off">off — 不隔离</option>
                <option value="os_user">os_user — Linux 用户</option>
                <option value="os_user_sandbox">os_user_sandbox — 用户 + bwrap</option>
              </select>
            </label>
            <p className="muted" style={{ marginTop: ".5rem", maxWidth: 560 }}>
              选 os_user / os_user_sandbox 时会自动创建对应 Linux 隔离用户（若不存在）。
            </p>
          </div>
        </form>
      </Modal>

      {passwordModal && (
        <PasswordModal
          operator={passwordModal.operator}
          password={passwordModal.password}
          serverUrl={serverUrl}
          onClose={() => setPasswordModal(null)}
        />
      )}
    </div>
  );
}
