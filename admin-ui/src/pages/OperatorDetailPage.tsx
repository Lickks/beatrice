import { FormEvent, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import PackModal from "../components/PackModal";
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

type DetailTab = "pack" | "usage" | "ws" | "sess" | "iso";

const DETAIL_TABS: Array<{ id: DetailTab; label: string }> = [
  { id: "pack", label: "连接包" },
  { id: "usage", label: "用量" },
  { id: "ws", label: "工作区" },
  { id: "sess", label: "会话" },
  { id: "iso", label: "隔离" },
];

export default function OperatorDetailPage() {
  const { name = "" } = useParams();
  const { token } = useAuth();
  const navigate = useNavigate();
  const [op, setOp] = useState<any>(null);
  const [displayName, setDisplayName] = useState("");
  const [wsName, setWsName] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [err, setErr] = useState("");
  const [pack, setPack] = useState<any | null>(null);
  const [tab, setTab] = useState<DetailTab>("pack");
  const [isoUser, setIsoUser] = useState("");
  const [isoUid, setIsoUid] = useState("");
  const [isoBusy, setIsoBusy] = useState(false);
  const [wsQuotaMode, setWsQuotaMode] = useState<"global" | "custom" | "unlimited">("global");
  const [wsQuotaMb, setWsQuotaMb] = useState("");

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
        const info = await rpc<{ public_base_url: string }>(token, "admin_public_base_url");
        setServerUrl(info.public_base_url || "http://127.0.0.1:8788");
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

  const toggleActive = async () => {
    if (!token) return;
    try {
      await rpc(token, "admin_operator_set_active", { name, active: !op.active });
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    }
  };

  /** 查看已存档的连接包 JSON（可重复打开）。 */
  const viewPack = async () => {
    if (!token) return;
    setErr("");
    try {
      const p = await rpc<any>(token, "admin_connection_pack_get", { operator: name });
      if (p?.needs_regenerate || !p?.client_profile) {
        setErr("当前 token 没有存档的连接包（升级前签发的）。点「重新生成连接包」一次后即可重复查看。");
        return;
      }
      setPack(p);
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    }
  };

  /** 一个账号默认只有一个连接包：重新生成 = 吊销旧 token 并签发新包。 */
  const regeneratePack = async () => {
    if (!token) return;
    if (!confirm(`重新生成 ${name} 的连接包？\n旧连接会立刻失效。`)) return;
    try {
      const p = await rpc(token, "admin_token_rotate", {
        operator: name,
        label: "connection-pack",
        with_claim: false,
        server_url: serverUrl.trim() || undefined,
      });
      setPack(p);
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    }
  };

  const createWs = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    try {
      await rpc(token, "admin_workspace_create", { operator: name, name: wsName.trim() });
      setWsName("");
      await load();
    } catch (ex: any) {
      setErr(ex.message);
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

  const setLifecycle = async (lifecycle: "suspended" | "active" | "archived") => {
    if (!token) return;
    const method =
      lifecycle === "suspended"
        ? "admin_operator_suspend"
        : lifecycle === "archived"
          ? "admin_operator_archive"
          : "admin_operator_resume";
    if (lifecycle !== "active" && !confirm(`${lifecycle === "suspended" ? "停用" : "归档"} ${name}？`)) return;
    try {
      await rpc(token, method, { name });
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    }
  };

  /** 物理删除账号：两层确认，第一层说明后果，第二层要求输入账号名。 */
  const deleteOp = async () => {
    if (!token) return;
    const first = confirm(
      `删除账号 ${name} 将永久清除，不可恢复：\n\n` +
        `· 个人工作区全部文件（${op.personal_root}）\n` +
        `· 全部连接包与 Token（客户端连接立即失效）\n` +
        `· 全部会话记录与用量（usage / turns）\n` +
        `· Linux 用户（${op.unix_user || "awb_" + name}）\n\n` +
        `请确认该账号没有需要保留的数据；需要留底请先「归档」。`
    );
    if (!first) return;
    const typed = prompt(`再次输入账号名 ${name} 确认永久删除（回车后立即执行，无法撤销）：`);
    if (typed !== name) {
      setErr("账号名不一致，已取消删除");
      return;
    }
    try {
      await rpc(token, "admin_operator_delete", { name });
      navigate("/operators");
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    }
  };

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
            {op.lifecycle && op.lifecycle !== "active" && (
              <span className="badge warn">{op.lifecycle}</span>
            )}
          </div>
        </div>
        <button className="secondary" onClick={() => load().catch((e) => setErr(e.message))}>
          <IconRefresh />
          刷新
        </button>
      </div>
      {err && <p className="err">{err}</p>}

      <div className="panel">
        <form className="row" onSubmit={saveName}>
          <label>
            显示名
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </label>
          <button type="submit">保存</button>
          <button type="button" className={op.active ? "danger" : "secondary"} onClick={toggleActive}>
            {op.active ? "停用账号" : "启用账号"}
          </button>
        </form>
        <p className="muted" style={{ marginTop: ".75rem" }}>
          Personal Root: <code>{op.personal_root}</code>
        </p>
        <p className="muted">
          停用 = 该账号全部 token 立刻 401。连接包与 Token 绑定本账号，见下方「连接包」页签。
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
      {tab === "pack" && (
        <div>
          <div className="panel">
            <h3>连接包</h3>
            <p className="muted">
              一个账号默认只有一个连接包。可随时「查看连接包」复制 JSON；只有换包时才点「重新生成」（旧连接立刻失效）。
            </p>
            <div className="row">
              <label style={{ flex: 1, minWidth: 260 }}>
                server_url（重新生成时写入连接包）
                <input value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} style={{ width: "100%" }} />
              </label>
              <button type="button" onClick={viewPack}>
                查看连接包
              </button>
              <button type="button" className="secondary" onClick={regeneratePack}>
                重新生成
              </button>
            </div>
            {serverUrl && (
              <p className="muted" style={{ marginTop: ".5rem" }}>
                重新生成时 server_url = <code>{serverUrl.replace(/\/$/, "")}</code>
              </p>
            )}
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
                      <div className="empty">暂无有效 token，点上方「重新生成连接包」</div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "iso" && (
        <div>
          <div className="panel">
            <h3>Linux 用户隔离</h3>
            <p className="muted">
              当前模式：<b>{op.isolation_mode || "off"}</b>
              {op.unix_user ? ` · unix 用户 ${op.unix_user} (uid ${op.unix_uid ?? "?"} / gid ${op.unix_gid ?? "?"})` : ""}
              {op.home_dir ? ` · HOME ${op.home_dir}` : ""}
              {op.lifecycle ? ` · 状态 ${op.lifecycle}` : ""}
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
          <div className="panel">
            <h3>生命周期</h3>
            <div className="row">
              {op.lifecycle !== "suspended" && (
                <button type="button" className="danger" onClick={() => setLifecycle("suspended")}>
                  停用（吊销全部 token）
                </button>
              )}
              {op.lifecycle === "suspended" && (
                <button type="button" onClick={() => setLifecycle("active")}>
                  恢复
                </button>
              )}
              {op.lifecycle !== "archived" && (
                <button type="button" className="danger" onClick={() => setLifecycle("archived")}>
                  归档（不可登录）
                </button>
              )}
            </div>
            <div
              style={{
                marginTop: "1rem",
                paddingTop: ".85rem",
                borderTop: "1px solid rgba(128,128,128,.25)",
              }}
            >
              <button type="button" className="danger" onClick={deleteOp}>
                删除账号（永久清除 · 不可恢复）
              </button>
              <p className="muted" style={{ marginTop: ".45rem", maxWidth: 560 }}>
                物理删除：个人工作区全部文件、连接包与 Token、会话与用量记录、Linux
                用户一并清除。需要留底请先「归档」。
              </p>
            </div>
          </div>
        </div>
      )}

      {tab === "usage" && token && <UsagePanel token={token} operator={name} />}

      {tab === "ws" && (
        <>
          <form className="row" onSubmit={createWs} style={{ margin: ".75rem 0 1rem" }}>
            <label>
              新工作区名
              <input value={wsName} onChange={(e) => setWsName(e.target.value)} required placeholder="default" />
            </label>
            <button type="submit">代建</button>
          </form>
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
                  <th>创建</th>
                </tr>
              </thead>
              <tbody>
                {(op.workspaces || []).map((w: any) => (
                  <tr key={w.id}>
                    <td>{w.name}</td>
                    <td className="muted mono">{w.path}</td>
                    <td className="muted">{w.created_at}</td>
                  </tr>
                ))}
                {!(op.workspaces || []).length && (
                  <tr>
                    <td colSpan={3}>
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

      {pack && <PackModal pack={pack} onClose={() => setPack(null)} />}
    </div>
  );
}
