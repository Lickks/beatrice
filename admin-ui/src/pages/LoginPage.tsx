import { FormEvent, useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { useAuth } from "../auth";
import { IconBrand } from "../icons";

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
    <div className="login-stage">
      <div className="login">
        <div className="brand">
          <span className="brand-mark">
            <IconBrand />
          </span>
          <span>
            <div className="brand-title">AWB 管理端</div>
            <div className="brand-sub">Agent Workbench</div>
          </span>
        </div>
        <h1>登录</h1>
        <p className="lead">粘贴 admin_token 进入管理端。</p>
        <form onSubmit={onSubmit}>
          <label>
            Admin Token
            <input
              value={val}
              onChange={(e) => setVal(e.target.value)}
              placeholder="admin-…"
              autoFocus
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <div className="submit">
            <button type="submit" disabled={busy || !val.trim()}>
              {busy ? "验证中…" : "登录"}
            </button>
          </div>
          {err && (
            <p className="err" style={{ marginTop: ".9rem" }}>
              {err}
            </p>
          )}
        </form>
      </div>
    </div>
  );
}
