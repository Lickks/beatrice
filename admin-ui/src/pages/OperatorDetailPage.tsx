import { FormEvent, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import PackModal from "../components/PackModal";
import UsagePanel from "../components/UsagePanel";
import { IconBack, IconCheck, IconRefresh, IconX } from "../icons";

function claimStatus(c: any): { text: string; cls: string } {
  if (c.revoked_at) return { text: "已作废", cls: "neutral" };
  if (c.redeemed_at) return { text: "已领取", cls: "ok" };
  if (!c.has_payload) return { text: "已关闭", cls: "neutral" };
  return { text: "待领取", cls: "warn" };
}

function tokenStatus(t: any): { text: string; cls: string } {
  if (t.revoked_at) return { text: "已吊销", cls: "danger" };
  return { text: "有效", cls: "ok" };
}

export default function OperatorDetailPage() {
  const { name = "" } = useParams();
  const { token } = useAuth();
  const [op, setOp] = useState<any>(null);
  const [displayName, setDisplayName] = useState("");
  const [wsName, setWsName] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [err, setErr] = useState("");
  const [pack, setPack] = useState<any | null>(null);
  const [tab, setTab] = useState<"usage" | "pack" | "ws" | "sess" | "iso">("pack");
  const [isoUser, setIsoUser] = useState("");
  const [isoUid, setIsoUid] = useState("");
  const [isoBusy, setIsoBusy] = useState(false);

  const load = async () => {
    if (!token || !name) return;
    const r = await rpc(token, "admin_operator_get", { name });
    setOp(r);
    setDisplayName(r.display_name || "");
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

  const issue = async () => {
    if (!token) return;
    try {
      const p = await rpc(token, "admin_token_issue", {
        operator: name,
        label: "admin-ui",
        with_claim: true,
        server_url: serverUrl.trim() || undefined,
      });
      setPack(p);
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    }
  };

  const rotate = async () => {
    if (!token) return;
    if (!confirm(`轮换 ${name} 的连接包？\n将吊销全部旧 token 并签发新包（只显示一次）。`)) return;
    try {
      const p = await rpc(token, "admin_token_rotate", {
        operator: name,
        label: "rotate",
        with_claim: true,
        server_url: serverUrl.trim() || undefined,
      });
      setPack(p);
      await load();
    } catch (ex: any) {
      setErr(ex.message);
    }
  };

  const revoke = async (tokenId: string) => {
    if (!token) return;
    if (!confirm(`吊销 ${tokenId}？`)) return;
    await rpc(token, "admin_token_revoke", { token_id: tokenId });
    await load();
  };

  const revokeClaim = async (claimId: string) => {
    if (!token) return;
    if (!confirm("作废该领取码？")) return;
    await rpc(token, "admin_claim_revoke", { claim_id: claimId });
    await load();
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

  return (
    <div>
      <p style={{ marginTop: 0 }}>
        <Link className="link" to="/">
          <IconBack />
          <span style={{ marginLeft: ".3rem" }}>账号列表</span>
        </Link>
      </p>
      <div className="page-head" style={{ marginBottom: ".9rem" }}>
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

      <div className="detail-layout">
        <aside className="subnav">
          <div className="subnav-label">账号详情</div>
          <button className={tab === "pack" ? "on" : ""} onClick={() => setTab("pack")}>
            连接包
          </button>
          <button className={tab === "usage" ? "on" : ""} onClick={() => setTab("usage")}>
            用量
          </button>
          <button className={tab === "ws" ? "on" : ""} onClick={() => setTab("ws")}>
            工作区
          </button>
          <button className={tab === "sess" ? "on" : ""} onClick={() => setTab("sess")}>
            会话
          </button>
          <button className={tab === "iso" ? "on" : ""} onClick={() => setTab("iso")}>
            隔离
          </button>
        </aside>
        <section className="subnav-content">
      {tab === "pack" && (
        <div>
          <div className="panel">
            <h3>连接包（绑定本账号）</h3>
            <p className="muted">
              创建账号时已自动签发过一次。这里可补发或轮换。明文 token 只在弹窗出现一次，关闭后无法再看。
            </p>
            <div className="row">
              <label style={{ flex: 1, minWidth: 260 }}>
                server_url
                <input value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} style={{ width: "100%" }} />
              </label>
              <button type="button" onClick={issue}>
                再签发
              </button>
              <button type="button" className="danger" onClick={rotate}>
                轮换（吊销旧 token）
              </button>
            </div>
            {serverUrl && (
              <p className="muted" style={{ marginTop: ".5rem" }}>
                包内 server_url = <code>{serverUrl.replace(/\/$/, "")}</code>
              </p>
            )}
          </div>

          <h3 style={{ margin: "1.1rem 0 .5rem", fontSize: "14px", color: "var(--text-strong)" }}>Token</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>标签</th>
                  <th>创建</th>
                  <th>最近使用</th>
                  <th>状态</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {(op.tokens || []).map((t: any) => {
                  const st = tokenStatus(t);
                  return (
                    <tr key={t.id}>
                      <td className="mono">{t.id}</td>
                      <td>{t.label}</td>
                      <td className="muted">{t.created_at}</td>
                      <td className="muted">{t.last_used_at || "—"}</td>
                      <td>
                        <span className={`badge ${st.cls}`}>{st.text}</span>
                      </td>
                      <td>
                        {!t.revoked_at && (
                          <button className="danger sm" onClick={() => revoke(t.id)}>
                            吊销
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {!(op.tokens || []).length && (
                  <tr>
                    <td colSpan={6}>
                      <div className="empty">暂无 token</div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <h3 style={{ margin: "1.1rem 0 .5rem", fontSize: "14px", color: "var(--text-strong)" }}>领取码</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>标签</th>
                  <th>状态</th>
                  <th>过期</th>
                  <th>创建</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {(op.claims || []).map((c: any) => {
                  const st = claimStatus(c);
                  return (
                    <tr key={c.id}>
                      <td className="mono">{c.id}</td>
                      <td>{c.label}</td>
                      <td>
                        <span className={`badge ${st.cls}`}>{st.text}</span>
                      </td>
                      <td className="muted">{c.expires_at}</td>
                      <td className="muted">{c.created_at}</td>
                      <td>
                        {!c.redeemed_at && !c.revoked_at && c.has_payload && (
                          <button className="danger sm" onClick={() => revokeClaim(c.id)}>
                            作废
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {!(op.claims || []).length && (
                  <tr>
                    <td colSpan={6}>
                      <div className="empty">暂无领取码</div>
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

        </section>
      </div>

      {pack && <PackModal pack={pack} onClose={() => setPack(null)} />}
    </div>
  );
}
