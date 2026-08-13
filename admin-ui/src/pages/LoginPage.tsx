import { FormEvent, useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { useAuth } from "../auth";

export default function LoginPage() {
  const { token, login } = useAuth();
  const nav = useNavigate();
  const [val, setVal] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  if (token) return <Navigate to="/" replace />;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await login(val.trim());
      nav("/", { replace: true });
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <h1>AWB 管理端</h1>
      <p className="muted">粘贴 admin_token 登录</p>
      <form onSubmit={onSubmit}>
        <label>
          Admin Token
          <input
            value={val}
            onChange={(e) => setVal(e.target.value)}
            placeholder="admin-..."
            autoFocus
            style={{ width: "100%" }}
          />
        </label>
        <div className="row" style={{ marginTop: "1rem" }}>
          <button type="submit" disabled={busy || !val.trim()}>
            {busy ? "验证中…" : "登录"}
          </button>
        </div>
        {err && <p className="err">{err}</p>}
      </form>
    </div>
  );
}
