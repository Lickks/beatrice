import { FormEvent, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import Modal from "../components/Modal";
import PasswordModal from "../components/PasswordModal";
import UsagePanel from "../components/UsagePanel";
import { IconBack, IconCheck, IconRefresh, IconX } from "../icons";

function tokenStatus(t: any): { text: string; cls: string } {
  if (t.revoked_at) return { text: "已吊销", cls: "danger" };
  return { text: "有效", cls: "ok" };
}

function fmtBytes(n?: number | null): string {
  if (!n || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

type DetailTab = "password" | "ws" | "iso" | "lifecycle" | "usage" | "sess";

/** 按功能域分区：配置（密码/工作区/隔离/生命周期）在前，数据（用量/会话）在后。 */
const DETAIL_TABS: Array<{ id: DetailTab; label: string }> = [
  { id: "password", label: "密码与登录" },
  { id: "ws", label: "工作区" },
  { id: "iso", label: "隔离" },
  { id: "lifecycle", label: "生命周期" },
  { id: "usage", label: "用量" },
  { id: "sess", label: "会话" },
];

type ConfirmState =
  | { kind: "reset" }
  | { kind: "lifecycle"; target: "suspended" | "archived" }
  | { kind: "delete" }
  | null;

export default function OperatorDetailPage() {
  const { name = "" } = useParams();
  const { token } = useAuth();
  const navigate = useNavigate();
  const [op, setOp] = useState<any>(null);
  const [displayName, setDisplayName] = useState("");
  const [wsName, setWsName] = useState("");
  const [err, setErr] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [passwordModal, setPasswordModal] = useState<{ operator: string; password: string } | null>(null);
  const [tab, setTab] = useState<DetailTab>("password");
  const [isoUser, setIsoUser] = useState("");
  const [isoUid, setIsoUid] = useState("");
  const [isoBusy, setIsoBusy] = useState(false);
  const [wsQuotaMode, setWsQuotaMode] = useState<"global" | "custom" | "unlimited">("global");
  const [wsQuotaMb, setWsQuotaMb] = useState("");
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [busy, setBusy] = useState(false);
  const [wsOpen, setWsOpen] = useState(false);
  const [wsBusy, setWsBusy] = useState(false);

  const load = async () => {
    if (!token || !name) return;
    const r = await rpc(token, "admin_operator_get", { name });
    setOp(r);
    setDisplayName(r.display_name || "");
    const q = r.workspace_quota_bytes;
    if (q === 0) {
      setWsQuotaMode("unlimited");
    } else if (q && q > 0) {
      setWsQuotaMode("custom");
      setWsQuotaMb(String(Math.round(q / (1024 * 1024))));
    } else {
      setWsQuotaMode("global");
    }
  };

  useEffect(() => {
    if (!token) return;
    (async () => {
      try {
        const info = await rpc<{ public_base_url?: string }>(token, "admin_public_base_url");
        if (info.public_base_url) setServerUrl(info.public_base_url);
        await load();
      } catch (e: any) {
        setErr(e.message);
      }
    })();
  }, [token, name]);

  if (!op) {
    return (
      <div>
        <p className="muted">
          加载中… {err && <span className="err">{err}</span>}
        </p>
      </div>
    );
  }

  const saveName = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    try {
      await rpc(token, "admin_operator_update", { name, display_name: displayName });
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    }
  };

  /** 重置密码：生成新密码（只显示一次）并吊销该账号全部 token（旧会话立即失效）。 */
  const doResetPassword = async () => {
    if (!token) return;
    setConfirm(null);
    setBusy(true);
    setErr("");
    try {
      const res = await rpc<any>(token, "admin_operator_reset_password", { name });
      if (res?.password) {
        setPasswordModal({ operator: res.operator || name, password: res.password });
      }
      await load();
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  const createWs = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setWsBusy(true);
    setErr("");
    try {
      await rpc(token, "admin_workspace_create", { operator: name, name: wsName.trim() });
      setWsName("");
      setWsOpen(false);
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    } finally {
      setWsBusy(false);
    }
  };

  const saveQuota = async () => {
    if (!token) return;
    setErr("");
    let val: number | null;
    if (wsQuotaMode === "unlimited") {
      val = 0;
    } else if (wsQuotaMode === "custom") {
      const mb = Number(wsQuotaMb);
      if (!Number.isFinite(mb) || mb <= 0) {
        setErr("自定义配额必须是大于 0 的 MB 数");
        return;
      }
      val = Math.round(mb * 1024 * 1024);
    } else {
      val = null; // 跟随全局默认
    }
    try {
      await rpc(token, "admin_operator_update", { name, workspace_quota_bytes: val });
      await load();
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    }
  };

  const bindIsolation = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setIsoBusy(true);
    setErr("");
    try {
      await rpc(token, "admin_operator_set_isolation", {
        name,
        isolation_mode: "os_user",
        unix_user: isoUser.trim() || undefined,
        unix_uid: isoUid.trim() ? Number(isoUid.trim()) : undefined,
      });
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    } finally {
      setIsoBusy(false);
    }
  };

  const runDoctor = async () => {
    if (!token) return;
    setErr("");
    try {
      await rpc(token, "admin_operator_doctor", { name });
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    }
  };

  const runProvision = async () => {
    if (!token) return;
    setIsoBusy(true);
    setErr("");
    try {
      await rpc(token, "admin_operator_provision", { name });
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    } finally {
      setIsoBusy(false);
    }
  };

  const doSetLifecycle = async (lifecycle: "suspended" | "archived") => {
    if (!token) return;
    setConfirm(null);
    setBusy(true);
    setErr("");
    const method =
      lifecycle === "suspended" ? "admin_operator_suspend" : "admin_operator_archive";
    try {
      await rpc(token, method, { name });
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    } finally {
      setBusy(false);
    }
  };

  const resume = async () => {
    if (!token) return;
    setBusy(true);
    setErr("");
    try {
      await rpc(token, "admin_operator_resume", { name });
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    } finally {
      setBusy(false);
    }
  };

  /** 物理删除账号：弹窗说明后果，并要求输入账号名二次确认。 */
  const doDelete = async () => {
    if (!token) return;
    setConfirm(null);
    setBusy(true);
    setErr("");
    try {
      await rpc(token, "admin_operator_delete", { name });
      navigate("/operators");
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  const lifecycle = op.lifecycle || "active";

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="page-crumb">
            <Link className="link" to="/operators">
              <IconBack />
              <span style={{ marginLeft: ".3rem" }}>账号列表</span>
            </Link>
          </p>
          <div style={{ display: "flex", alignItems: "center", gap: ".6rem", flexWrap: "wrap" }}>
            <h1 className="page-title">{op.name}</h1>
            {op.active ? (
              <span className="badge ok">启用</span>
            ) : (
              <span className="badge neutral">停用</span>
            )}
            {lifecycle && lifecycle !== "active" && (
              <span className="badge warn">{lifecycle}</span>
            )}
          </div>
        </div>
        <button className="secondary" onClick={() => load().catch((e) => setErr(e.message))}>
          <IconRefresh />
          刷新
        </button>
      </div>
      {err && <p className="err">{err}</p>}

      {/* 账号信息卡：基本信息与显示名；状态开关统一走下方「生命周期」页签 */}
      <div className="panel">
        <h3>账号信息</h3>
        <form className="row" onSubmit={saveName}>
          <label>
            显示名
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </label>
          <button type="submit">保存</button>
        </form>
        <p className="muted" style={{ marginTop: ".75rem" }}>
          Personal Root: <code>{op.personal_root}</code>
        </p>
        <p className="muted">
          登录态（启用 / 停用）与归档、删除等状态操作见「生命周期」页签；密码见「密码与登录」页签。
        </p>
      </div>

      <nav className="tabs" role="tablist">
        {DETAIL_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={"tab" + (tab === t.id ? " active" : "")}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      {tab === "password" && (
        <div>
          <div className="panel">
            <h3>账号密码</h3>
            <p className="muted">
              用户凭账号 + 密码登录桌面端。密码只存哈希，管理员也无法查看；忘记密码直接「重置」——
              系统生成新密码（只显示一次），并吊销该账号全部 token，所有旧会话立即失效。
            </p>
            <div className="row" style={{ marginTop: ".6rem" }}>
              <button type="button" onClick={() => setConfirm({ kind: "reset" })}>
                重置密码（生成新密码 + 吊销会话）
              </button>
            </div>
          </div>

          <h3 style={{ margin: "1.1rem 0 .5rem", fontSize: "14px", color: "var(--text-strong)" }}>当前 Token</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>创建</th>
                  <th>最近使用</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {(op.tokens || [])
                  .filter((t: any) => !t.revoked_at)
                  .map((t: any) => {
                    const st = tokenStatus(t);
                    return (
                      <tr key={t.id}>
                        <td className="mono">{t.id}</td>
                        <td className="muted">{t.created_at}</td>
                        <td className="muted">{t.last_used_at || "—"}</td>
                        <td>
                          <span className={`badge ${st.cls}`}>{st.text}</span>
                        </td>
                      </tr>
                    );
                  })}
                {!(op.tokens || []).some((t: any) => !t.revoked_at) && (
                  <tr>
                    <td colSpan={4}>
                      <div className="empty">暂无有效 token（未登录 / 已全部吊销）</div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "iso" && (
        <div className="panel">
          <h3>Linux 用户隔离</h3>
          <p className="muted">
            当前模式：<b>{op.isolation_mode || "off"}</b>
            {op.unix_user ? ` · unix 用户 ${op.unix_user} (uid ${op.unix_uid ?? "?"} / gid ${op.unix_gid ?? "?"})` : ""}
            {op.home_dir ? ` · HOME ${op.home_dir}` : ""}
            {lifecycle !== "active" ? ` · 状态 ${lifecycle}` : ""}
          </p>
          {op.doctor && (
            <div className="panel" style={{ margin: ".6rem 0 0", boxShadow: "none" }}>
              {op.doctor.ok ? (
                <p className="ok" style={{ margin: 0 }}>
                  <IconCheck />
                  <span style={{ marginLeft: ".35rem" }}>Doctor：全部通过</span>
                </p>
              ) : (
                <p className="err" style={{ margin: 0 }}>
                  <IconX />
                  <span style={{ marginLeft: ".35rem" }}>Doctor：存在失败项</span>
                </p>
              )}
              {!op.doctor.ok && (
                <ul style={{ margin: ".6rem 0 0", paddingLeft: "1.2rem", fontSize: "13px" }}>
                  {(op.doctor.checks || []).map((c: any) => (
                    <li key={c.name} style={{ color: c.ok ? "var(--text)" : "var(--danger)", marginBottom: ".2rem" }}>
                      {c.name}: {c.ok ? "✓" : `✗ ${c.detail || ""}`}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <form className="row" onSubmit={bindIsolation} style={{ marginTop: ".75rem" }}>
            <label>
              Linux 用户名（如 awb_alice）
              <input
                value={isoUser}
                onChange={(e) => setIsoUser(e.target.value)}
                placeholder={op.unix_user || "awb_" + name}
              />
            </label>
            <label>
              UID（可选）
              <input value={isoUid} onChange={(e) => setIsoUid(e.target.value)} placeholder="30001" />
            </label>
            <button type="submit" disabled={isoBusy}>
              {isoBusy ? "处理中…" : "绑定 os_user"}
            </button>
          </form>
          <div className="row" style={{ marginTop: ".75rem" }}>
            <button type="button" onClick={runDoctor} disabled={isoBusy}>
              运行 Doctor
            </button>
            <button type="button" className="secondary" onClick={runProvision} disabled={isoBusy}>
              修复目录权限
            </button>
          </div>
        </div>
      )}

      {tab === "lifecycle" && (
        <>
          <div className="panel">
            <h3>账号状态</h3>
            <p className="muted">
              当前状态：
              {lifecycle === "suspended" ? (
                <b> 停用</b>
              ) : lifecycle === "archived" ? (
                <b> 已归档</b>
              ) : (
                <b> 启用</b>
              )}
              {lifecycle === "suspended" && " — 该账号全部 token 已吊销、运行时已停止，无法登录。"}
              {lifecycle === "archived" && " — 不可登录，Linux 用户绑定已解除，数据保留待清理。"}
              {lifecycle === "active" && " — 可正常登录使用。"}
            </p>
            <div className="row" style={{ marginTop: ".6rem" }}>
              {lifecycle !== "suspended" && (
                <button type="button" className="danger" onClick={() => setConfirm({ kind: "lifecycle", target: "suspended" })}>
                  停用（吊销全部 token）
                </button>
              )}
              {lifecycle === "suspended" && (
                <button type="button" onClick={resume} disabled={busy}>
                  恢复启用
                </button>
              )}
              {lifecycle !== "archived" && (
                <button type="button" className="danger" onClick={() => setConfirm({ kind: "lifecycle", target: "archived" })}>
                  归档（不可登录）
                </button>
              )}
            </div>
          </div>

          <div className="panel danger-zone">
            <h3>删除账号</h3>
            <p className="muted" style={{ maxWidth: 560 }}>
              物理删除：个人工作区全部文件、全部 Token 与登录会话、会话与用量记录、Linux
              用户一并清除，不可恢复。需要留底请先「归档」。
            </p>
            <button type="button" className="danger" onClick={() => setConfirm({ kind: "delete" })}>
              删除账号（永久清除 · 不可恢复）
            </button>
          </div>
        </>
      )}

      {tab === "usage" && token && <UsagePanel token={token} operator={name} />}

      {tab === "ws" && (
        <>
          <div className="row" style={{ margin: ".75rem 0 1rem" }}>
            <button type="button" onClick={() => setWsOpen(true)}>
              代建工作区
            </button>
          </div>
          <div className="panel" style={{ marginBottom: "1rem" }}>
            <h3>磁盘配额</h3>
            <p className="muted">
              当前用量 <b>{fmtBytes(op.workspace_usage_bytes)}</b>
              {op.workspace_quota_limit
                ? ` / ${fmtBytes(op.workspace_quota_limit)}（${op.workspace_quota_used_percent ?? 0}%）`
                : "（未限配额）"}
            </p>
            {op.workspace_quota_limit ? (
              <div
                style={{
                  height: 8,
                  background: "rgba(128,128,128,.18)",
                  borderRadius: 4,
                  overflow: "hidden",
                  margin: ".5rem 0 .85rem",
                  maxWidth: 480,
                }}
              >
                <div
                  style={{
                    width: `${Math.min(100, op.workspace_quota_used_percent || 0)}%`,
                    height: "100%",
                    background:
                      (op.workspace_quota_used_percent || 0) >= 90 ? "var(--danger)" : "var(--ok)",
                    transition: "width .3s",
                  }}
                />
              </div>
            ) : null}
            <div className="row">
              <label>
                账号配额
                <select
                  value={wsQuotaMode}
                  onChange={(e) => setWsQuotaMode(e.target.value as "global" | "custom" | "unlimited")}
                >
                  <option value="global">跟随全局默认</option>
                  <option value="custom">自定义</option>
                  <option value="unlimited">不限</option>
                </select>
              </label>
              {wsQuotaMode === "custom" && (
                <label>
                  配额大小（MB）
                  <input
                    type="number"
                    min={1}
                    value={wsQuotaMb}
                    onChange={(e) => setWsQuotaMb(e.target.value)}
                    style={{ width: "7rem" }}
                  />
                </label>
              )}
              <button type="button" onClick={saveQuota}>
                保存配额
              </button>
            </div>
            <p className="muted" style={{ marginTop: ".55rem" }}>
              超限后：上传/写盘被拒、新会话无法启动；Linux 沙箱下终端降为只读以便清理。清出空间或调高配额后自动恢复。
            </p>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>路径</th>
                  <th>占用</th>
                  <th>创建</th>
                </tr>
              </thead>
              <tbody>
                {(op.workspaces || []).map((w: any) => (
                  <tr key={w.id}>
                    <td>{w.name}</td>
                    <td className="muted mono">{w.path}</td>
                    <td>{fmtBytes(w.usage_bytes)}</td>
                    <td className="muted">{w.created_at}</td>
                  </tr>
                ))}
                {!(op.workspaces || []).length && (
                  <tr>
                    <td colSpan={4}>
                      <div className="empty">暂无工作区</div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "sess" && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>标题</th>
                <th>Claude 会话</th>
                <th>工作区</th>
                <th>状态</th>
                <th>更新</th>
              </tr>
            </thead>
            <tbody>
              {(op.sessions || []).map((s: any) => (
                <tr key={s.id}>
                  <td className="mono">{s.id}</td>
                  <td>{s.title}</td>
                  <td className="muted mono">{s.resume_id || "—"}</td>
                  <td>{s.workspace_name}</td>
                  <td>
                    {s.status === "running" ? (
                      <span className="badge warn">运行中</span>
                    ) : s.status === "completed" || s.status === "idle" ? (
                      <span className="badge ok">{s.status}</span>
                    ) : (
                      <span className="badge neutral">{s.status}</span>
                    )}
                  </td>
                  <td className="muted">{s.updated_at}</td>
                </tr>
              ))}
              {!(op.sessions || []).length && (
                <tr>
                  <td colSpan={6}>
                    <div className="empty">暂无会话</div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        open={wsOpen}
        title={`为 ${name} 代建工作区`}
        onClose={() => setWsOpen(false)}
        footer={
          <>
            <button type="button" className="secondary" onClick={() => setWsOpen(false)} disabled={wsBusy}>
              取消
            </button>
            <button type="submit" form="create-ws-form" disabled={wsBusy || !wsName.trim()}>
              {wsBusy ? "创建中…" : "创建"}
            </button>
          </>
        }
      >
        <form id="create-ws-form" onSubmit={createWs}>
          <label>
            工作区名
            <input
              autoFocus
              value={wsName}
              onChange={(e) => setWsName(e.target.value)}
              required
              placeholder="default"
            />
          </label>
          <p className="muted" style={{ marginTop: ".55rem" }}>
            创建后自动挂到账号的 <code>workspaces/</code> 下，并归该账号 Linux 用户所有。
          </p>
        </form>
      </Modal>

      {/* ── 统一确认弹窗：替换全部原生 confirm / prompt ── */}
      <ConfirmDialog
        open={confirm?.kind === "reset"}
        title={`重置 ${name} 的密码？`}
        body={
          <>
            <p className="muted">生成的新密码只会显示一次，请立即复制发给用户。</p>
            <p className="muted" style={{ margin: ".35rem 0 0" }}>
              该账号所有已登录会话（token）会<strong>立即失效</strong>，需要重新登录。
            </p>
          </>
        }
        confirmLabel="重置密码"
        busy={busy}
        onConfirm={doResetPassword}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm?.kind === "lifecycle"}
        title={
          confirm?.kind === "lifecycle" && confirm.target === "suspended"
            ? `停用 ${name}？`
            : `归档 ${name}？`
        }
        body={
          confirm?.kind === "lifecycle" && confirm.target === "suspended" ? (
            <p className="muted">该账号全部 token 立即失效，运行时停止，无法登录；可随时「恢复启用」。</p>
          ) : (
            <p className="muted">
              归档后不可登录，Linux 用户绑定解除，数据保留在磁盘；需要留底时用归档而不是删除。
            </p>
          )
        }
        confirmLabel={confirm?.kind === "lifecycle" && confirm.target === "suspended" ? "停用" : "归档"}
        danger
        busy={busy}
        onConfirm={() => confirm?.kind === "lifecycle" && doSetLifecycle(confirm.target)}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm?.kind === "delete"}
        title={`删除账号 ${name}`}
        body={
          <>
            <p className="muted">此操作永久清除，不可恢复：</p>
            <ul style={{ margin: ".4rem 0 0", paddingLeft: "1.2rem", fontSize: "13px", color: "var(--muted)" }}>
              <li>个人工作区全部文件（{op.personal_root}）</li>
              <li>全部 Token 与登录会话（客户端连接立即失效）</li>
              <li>全部会话记录与用量（usage / turns）</li>
              <li>Linux 用户（{op.unix_user || "awb_" + name}）</li>
            </ul>
            <p className="muted" style={{ margin: ".5rem 0 0" }}>
              请确认该账号没有需要保留的数据；需要留底请先「归档」。
            </p>
          </>
        }
        confirmLabel="永久删除"
        danger
        busy={busy}
        requiredInput={name}
        inputLabel={`输入账号名 ${name} 以确认`}
        inputPlaceholder={name}
        onConfirm={doDelete}
        onCancel={() => setConfirm(null)}
      />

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
