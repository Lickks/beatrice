import { FormEvent, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import PackModal from "../components/PackModal";
import UsagePanel from "../components/UsagePanel";

export default function OperatorDetailPage() {
  const { name = "" } = useParams();
  const { token } = useAuth();
  const [op, setOp] = useState<any>(null);
  const [displayName, setDisplayName] = useState("");
  const [wsName, setWsName] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [err, setErr] = useState("");
  const [pack, setPack] = useState<any | null>(null);
  const [tab, setTab] = useState<"usage" | "tokens" | "ws" | "sess">("usage");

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

  if (!op) return <p className="muted">加载中… {err && <span className="err">{err}</span>}</p>;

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

  return (
    <div>
      <p>
        <Link to="/">← 账号列表</Link>
      </p>
      <h2>
        {op.name} <span className="muted">({op.active ? "启用" : "停用"})</span>
      </h2>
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
        <div className="row" style={{ marginTop: ".75rem" }}>
          <label style={{ flex: 1, minWidth: 260 }}>
            连接包 server_url
            <input value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} style={{ width: "100%" }} />
          </label>
          <button type="button" onClick={issue}>
            签发连接包
          </button>
          <button type="button" className="danger" onClick={rotate}>
            轮换连接包
          </button>
        </div>
        <p className="muted">Personal Root: {op.personal_root}</p>
        <p className="muted">停用 = 该账号全部 token 立刻 401。轮换 = 吊销全部旧 token 并签发新包。</p>
      </div>

      <div className="tabs">
        <button className={tab === "usage" ? "on" : ""} onClick={() => setTab("usage")}>
          用量
        </button>
        <button className={tab === "tokens" ? "on" : ""} onClick={() => setTab("tokens")}>
          Token
        </button>
        <button className={tab === "ws" ? "on" : ""} onClick={() => setTab("ws")}>
          工作区
        </button>
        <button className={tab === "sess" ? "on" : ""} onClick={() => setTab("sess")}>
          会话
        </button>
      </div>

      {tab === "usage" && token && <UsagePanel token={token} operator={name} />}

      {tab === "tokens" && (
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
            {(op.tokens || []).map((t: any) => (
              <tr key={t.id}>
                <td>{t.id}</td>
                <td>{t.label}</td>
                <td>{t.created_at}</td>
                <td>{t.last_used_at || "—"}</td>
                <td>{t.revoked_at ? "已吊销" : "有效"}</td>
                <td>
                  {!t.revoked_at && (
                    <button className="danger" onClick={() => revoke(t.id)}>
                      吊销
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {tab === "ws" && (
        <>
          <form className="row" onSubmit={createWs} style={{ marginBottom: "1rem" }}>
            <label>
              新工作区名
              <input value={wsName} onChange={(e) => setWsName(e.target.value)} required />
            </label>
            <button type="submit">代建</button>
          </form>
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
                  <td className="muted">{w.path}</td>
                  <td>{w.created_at}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {tab === "sess" && (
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
                <td>{s.id}</td>
                <td>{s.title}</td>
                <td className="muted" style={{ fontFamily: "monospace", fontSize: 12 }}>
                  {s.resume_id || "—"}
                </td>
                <td>{s.workspace_name}</td>
                <td>{s.status}</td>
                <td>{s.updated_at}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {pack && <PackModal pack={pack} onClose={() => setPack(null)} />}
    </div>
  );
}
