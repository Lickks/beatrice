import { useState, type FormEvent } from "react";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";

/** 登录：粘贴 admin token，whoami 返回管理员才算通过。成功后由 LoginRoute 跳回原地址。 */
export function LoginPage() {
  const { login } = useAuth();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const t = token.trim();
    if (!t || busy) return;
    setBusy(true);
    setError(null);
    try {
      await login(t);
    } catch (err) {
      setError(friendlyError(err));
      setBusy(false);
    }
  };

  return (
    <main className="login">
      <form className="login-card" onSubmit={submit}>
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            B
          </span>
          <span>Beatrice 管理端</span>
        </div>
        <label className="login-field">
          <span>管理员 token</span>
          <input
            className="input"
            type="password"
            autoComplete="off"
            autoFocus
            value={token}
            disabled={busy}
            onChange={(e) => setToken(e.target.value)}
          />
        </label>
        {error && <p className="step-error">■ {error}</p>}
        <p className="muted">凭证只保存在当前浏览器标签页内。</p>
        <button type="submit" className="btn btn-primary" disabled={busy || !token.trim()}>
          {busy ? "处理中…" : "登录"}
        </button>
      </form>
    </main>
  );
}
