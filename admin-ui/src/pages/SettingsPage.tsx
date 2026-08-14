import { FormEvent, useEffect, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";

type CatalogSummary = {
  source?: string;
  default_model?: string;
  model_count?: number;
  model_ids?: string[];
  error?: string | null;
};

type EngineAuthState = {
  mode: string;
  ready: boolean;
  status: string;
  gateway_base?: string | null;
  default_model?: string | null;
  error?: string | null;
  subscription?: {
    configured?: boolean;
    has_refresh?: boolean;
    expires_at?: number | null;
    scopes?: string[];
    subscription_type?: string | null;
    token_fingerprint?: string | null;
  };
  catalog?: CatalogSummary;
  daemons_stopped?: number;
  note?: string;
  modes?: string[];
};

export default function SettingsPage() {
  const { token } = useAuth();
  const [state, setState] = useState<EngineAuthState | null>(null);
  const [mode, setMode] = useState("gateway");
  const [oauthText, setOauthText] = useState("");
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);

  const load = async () => {
    if (!token) return;
    const r = await rpc<EngineAuthState>(token, "admin_engine_auth_get");
    setState(r);
    setMode(r.mode || "gateway");
  };

  useEffect(() => {
    if (!token) return;
    (async () => {
      try {
        setErr("");
        await load();
      } catch (e: any) {
        setErr(e.message || String(e));
      }
    })();
  }, [token]);

  const onSetMode = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const r = await rpc<EngineAuthState>(token, "admin_engine_auth_set", { mode });
      setState(r);
      setMode(r.mode || mode);
      setOk(
        r.note ||
          `已切换为 ${r.mode}` +
            (r.daemons_stopped ? `（已停 ${r.daemons_stopped} 个 cc-mgr daemon）` : "")
      );
      await load();
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  const onImportOauth = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const text = oauthText.trim();
      if (!text) throw new Error("请粘贴 claudeAiOauth JSON 或 accessToken");
      let payload: Record<string, unknown>;
      if (text.startsWith("{")) {
        payload = JSON.parse(text);
      } else {
        payload = { accessToken: text };
      }
      const r = await rpc<EngineAuthState>(token, "admin_claude_auth_update", {
        oauth: payload,
      });
      setState(r);
      setOauthText("");
      setOk(
        "订阅凭证已导入" +
          (r.daemons_stopped ? `（已停 ${r.daemons_stopped} 个 daemon）` : "")
      );
      await load();
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  const onClear = async () => {
    if (!token) return;
    if (!confirm("确定清除平台共享的 Claude 订阅凭证？")) return;
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const r = await rpc<EngineAuthState>(token, "admin_claude_auth_clear");
      setState(r);
      setOk("已清除订阅凭证");
      await load();
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  const onVerify = async () => {
    if (!token) return;
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const r = await rpc<any>(token, "admin_claude_auth_verify");
      setState(r);
      const v = r.verify;
      setOk(v ? `${v.ok ? "校验通过" : "校验失败"}：${v.detail || v.kind}` : "已校验");
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  const sub = state?.subscription;

  return (
    <div>
      <h2>设置</h2>
      <p className="muted">
        平台引擎认证：开发期用 lab 网关，上线可切到<strong>共享 Claude 订阅</strong>
        （全员共用一份凭证）。登录与凭证都在 <strong>Server 所在机器</strong>
        （与 Claude SDK / Claude Code 同机），不是操作员本机 Cindy。
      </p>

      {err && <p className="err">{err}</p>}
      {ok && <p className="ok">{ok}</p>}

      <div className="panel">
        <h3>当前状态</h3>
        {!state ? (
          <p className="muted">加载中…</p>
        ) : (
          <div className="row" style={{ gap: "1.5rem" }}>
            <div>
              <div className="muted">模式</div>
              <div>
                <strong>{state.mode}</strong>{" "}
                {state.ready ? (
                  <span className="ok">ready</span>
                ) : (
                  <span className="err">{state.status}</span>
                )}
              </div>
            </div>
            <div>
              <div className="muted">默认模型</div>
              <div>{state.default_model || "—"}</div>
            </div>
            <div>
              <div className="muted">模型目录</div>
              <div>
                {state.catalog?.source || "—"} · {state.catalog?.model_count ?? 0} 个
              </div>
            </div>
            {state.gateway_base && (
              <div>
                <div className="muted">网关</div>
                <div>{state.gateway_base}</div>
              </div>
            )}
            {state.error && <div className="err">{state.error}</div>}
          </div>
        )}
        {state?.catalog?.model_ids && state.catalog.model_ids.length > 0 && (
          <p className="muted" style={{ marginTop: ".75rem", wordBreak: "break-all" }}>
            ids: {state.catalog.model_ids.join(", ")}
          </p>
        )}
      </div>

      <div className="panel">
        <h3>切换模式</h3>
        <form onSubmit={onSetMode}>
          <div className="row">
            <label>
              引擎认证
              <select value={mode} onChange={(e) => setMode(e.target.value)} disabled={busy}>
                <option value="gateway">gateway — 开发网关（ANTHROPIC_BASE_URL）</option>
                <option value="claude_subscription">
                  claude_subscription — 平台共享 Claude 订阅
                </option>
              </select>
            </label>
            <button type="submit" disabled={busy}>
              保存模式
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={onVerify}>
              校验
            </button>
          </div>
        </form>
        <p className="muted" style={{ marginTop: ".75rem" }}>
          切换模式会停止现有 cc-mgr daemon；下次会话自动按新模式拉起。网关凭证仍来自容器 env；订阅凭证在下方导入。
        </p>
      </div>

      <div className="panel">
        <h3>Claude 订阅凭证（平台共享）</h3>
        <p className="muted">
          在 <strong>AWB Server 主机</strong>上完成 Claude 订阅登录（容器/主机里的{" "}
          <code>claude</code> CLI，与 cc-mgr / Claude SDK 同环境），再把该机的{" "}
          <code>claudeAiOauth</code>（access + refresh）导入此处。平台只给各 Operator
          子进程注入 access，refresh 留在 Server 侧托管。不要在操作员本机 Cindy 登录来当平台凭证。
        </p>
        {sub?.configured ? (
          <div className="row" style={{ marginBottom: ".75rem" }}>
            <span className="ok">已配置</span>
            <span className="muted">fp={sub.token_fingerprint}</span>
            <span className="muted">
              refresh={sub.has_refresh ? "有" : "无"}
            </span>
            {sub.subscription_type && (
              <span className="muted">type={sub.subscription_type}</span>
            )}
            <button type="button" className="danger" disabled={busy} onClick={onClear}>
              清除凭证
            </button>
          </div>
        ) : (
          <p className="muted">未配置订阅凭证</p>
        )}
        <form onSubmit={onImportOauth}>
          <label style={{ width: "100%" }}>
            粘贴 JSON（推荐整包）或单独 accessToken
            <textarea
              value={oauthText}
              onChange={(e) => setOauthText(e.target.value)}
              rows={8}
              disabled={busy}
              placeholder={`{\n  "claudeAiOauth": {\n    "accessToken": "...",\n    "refreshToken": "...",\n    "expiresAt": 0,\n    "scopes": ["user:inference"]\n  }\n}`}
              style={{
                width: "100%",
                marginTop: ".35rem",
                background: "#0d1218",
                border: "1px solid var(--border)",
                color: "var(--text)",
                borderRadius: 8,
                padding: ".6rem",
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
                fontSize: ".85rem",
              }}
            />
          </label>
          <div className="row" style={{ marginTop: ".75rem" }}>
            <button type="submit" disabled={busy || !oauthText.trim()}>
              导入凭证
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
