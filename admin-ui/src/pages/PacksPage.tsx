import { useEffect, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";
import PackModal from "../components/PackModal";

export default function PacksPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<any[]>([]);
  const [ops, setOps] = useState<any[]>([]);
  const [operator, setOperator] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [err, setErr] = useState("");
  const [pack, setPack] = useState<any | null>(null);

  const load = async () => {
    if (!token) return;
    const [c, o, info] = await Promise.all([
      rpc<{ claims: any[] }>(token, "admin_claim_list"),
      rpc<{ operators: any[] }>(token, "admin_operator_list"),
      rpc<{ public_base_url: string }>(token, "admin_public_base_url"),
    ]);
    setRows(c.claims || []);
    setOps(o.operators || []);
    if (!operator && o.operators?.[0]) setOperator(o.operators[0].name);
    if (!serverUrl) setServerUrl(info.public_base_url || "http://127.0.0.1:8788");
  };

  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [token]);

  const issue = async () => {
    if (!token || !operator) return;
    try {
      const p = await rpc(token, "admin_token_issue", {
        operator,
        label: "pack-center",
        with_claim: true,
        server_url: serverUrl.trim() || undefined,
      });
      setPack(p);
      await load();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  const rotate = async () => {
    if (!token || !operator) return;
    if (!confirm(`轮换 ${operator}？将吊销全部旧 token 并签发新包。`)) return;
    try {
      const p = await rpc(token, "admin_token_rotate", {
        operator,
        with_claim: true,
        server_url: serverUrl.trim() || undefined,
      });
      setPack(p);
      await load();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  const revoke = async (id: string) => {
    if (!token || !confirm("作废该领取码？")) return;
    await rpc(token, "admin_claim_revoke", { claim_id: id });
    await load();
  };

  const statusOf = (c: any) => {
    if (c.revoked_at) return "已作废";
    if (c.redeemed_at) return "已领取";
    if (!c.has_payload) return "已关闭";
    return "待领取";
  };

  return (
    <div>
      <h2>连接包 / 领取码</h2>
      <div className="panel">
        <div className="row">
          <label>
            账号
            <select value={operator} onChange={(e) => setOperator(e.target.value)}>
              {ops.map((o) => (
                <option key={o.id} value={o.name}>
                  {o.name}
                </option>
              ))}
            </select>
          </label>
          <label style={{ flex: 1, minWidth: 240 }}>
            server_url
            <input value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} style={{ width: "100%" }} />
          </label>
          <button onClick={issue} disabled={!operator}>
            签发
          </button>
          <button className="danger" onClick={rotate} disabled={!operator}>
            轮换
          </button>
        </div>
        {serverUrl && (
          <p className="muted" style={{ marginTop: ".5rem" }}>
            预览：包内 server_url = <code>{serverUrl.replace(/\/$/, "")}</code>
          </p>
        )}
      </div>
      {err && <p className="err">{err}</p>}
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Operator</th>
            <th>标签</th>
            <th>状态</th>
            <th>过期</th>
            <th>创建</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.id}>
              <td>{c.id}</td>
              <td>{c.operator}</td>
              <td>{c.label}</td>
              <td>{statusOf(c)}</td>
              <td>{c.expires_at}</td>
              <td>{c.created_at}</td>
              <td>
                {!c.redeemed_at && !c.revoked_at && c.has_payload && (
                  <button className="danger" onClick={() => revoke(c.id)}>
                    作废
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {pack && <PackModal pack={pack} onClose={() => setPack(null)} />}
    </div>
  );
}
