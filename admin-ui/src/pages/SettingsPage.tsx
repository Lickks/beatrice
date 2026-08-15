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
    host_login_available?: boolean;
    host_path?: string | null;
    source?: string | null;
    host_candidates?: string[];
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

  const onSyncHost = async () => {
    if (!token) return;
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const r = await rpc<any>(token, "admin_claude_auth_sync_host");
      setState(r);
      const path = r.synced?.host_path || r.subscription?.host_path || "";
      setOk(
        "已从 Server 主机 Claude 登录同步凭证" +
          (path ? `（${path}）` : "") +
          (r.daemons_stopped ? ` · 已停 ${r.daemons_stopped} 个 daemon` : "")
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
    if (!confirm("确定清除平台缓存的 Claude 订阅凭证？\n（主机 ~/.claude 登录本身不会删；下次会再自动同步）"))
      return;
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const r = await rpc<EngineAuthState>(token, "admin_claude_auth_clear");
      setState(r);
      setOk("已清除平台凭证缓存");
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
      <div className="page-head">
        <div>
          <h1 className="page-title">设置</h1>
          <p className="page-desc">
            平台引擎认证：开发期用 lab 网关；上线切 <strong>claude_subscription</strong>
            （直连 Anthropic OAuth，不经本机/lab 网关）。
            订阅登录在 <strong>AWB Server 主机</strong>（与 Claude SDK / cc-mgr 同机）完成；
            Server 会自动读取该机 <code>~/.claude/.credentials.json</code>，一般不用手贴 token。
          </p>
        </div>
      </div>

      {err && <p className="err">{err}</p>}
      {ok && <p className="ok">{ok}</p>}

      <div className="panel">
        <h3>当前状态</h3>
        {!state ? (
          <p className="muted">加载中…</p>
        ) : (
          <div className="row" style={{ gap: "2rem" }}>
            <div>
              <div className="muted">模式</div>
              <div style={{ display: "flex", alignItems: "center", gap: ".5rem", marginTop: ".2rem" }}>
                <strong>{state.mode}</strong>
                {state.ready ? (
                  <span className="badge ok">ready</span>
                ) : (
                  <span className="badge danger">{state.status || "error"}</span>
                )}
              </div>
            </div>
            <div>
              <div className="muted">默认模型</div>
              <div style={{ marginTop: ".2rem" }}>{state.default_model || "—"}</div>
            </div>
            <div>
              <div className="muted">模型目录</div>
              <div style={{ marginTop: ".2rem" }}>
                {state.catalog?.source || "—"} · {state.catalog?.model_count ?? 0} 个
              </div>
            </div>
            {state.gateway_base && (
              <div>
                <div className="muted">网关</div>
                <div style={{ marginTop: ".2rem" }}>{state.gateway_base}</div>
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
                  claude_subscription — 直连 Anthropic OAuth（不走网关）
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
          切换模式会停止现有 cc-mgr daemon；下次会话按新模式拉起。
        </p>
      </div>

      <div className="panel">
        <h3>Claude 订阅凭证（平台共享 · 自动同步）</h3>
        <p className="muted">
          正确流程：在 Server 容器/主机执行 Claude 订阅登录（例如{" "}
          <code>docker exec -it awb-server claude</code> 完成登录）→ 凭证落到该机{" "}
          <code>~/.claude/.credentials.json</code> → 本页自动读取，或点下方同步。
          不需要从本机 Cindy 复制 token。
        </p>
        {sub?.configured ? (
          <div className="row" style={{ marginBottom: ".85rem", gap: "1rem" }}>
            <span className="badge ok">已配置</span>
            <span className="muted">source={sub.source || "—"}</span>
            <span className="muted">fp={sub.token_fingerprint}</span>
            <span className="muted">refresh={sub.has_refresh ? "有" : "无"}</span>
            {sub.host_path && <span className="muted">host={sub.host_path}</span>}
            {sub.subscription_type && (
              <span className="muted">type={sub.subscription_type}</span>
            )}
          </div>
        ) : (
          <p className="muted" style={{ marginBottom: ".85rem" }}>
            未配置 · 主机登录{sub?.host_login_available ? "已检测到" : "未检测到"}
          </p>
        )}
        <div className="row">
          <button type="button" disabled={busy} onClick={onSyncHost}>
            同步本机 Claude 登录
          </button>
          {sub?.configured && (
            <button type="button" className="danger" disabled={busy} onClick={onClear}>
              清除平台缓存
            </button>
          )}
        </div>
        {sub?.host_candidates && sub.host_candidates.length > 0 && (
          <p className="muted" style={{ marginTop: ".75rem", wordBreak: "break-all" }}>
            扫描路径：{sub.host_candidates.join(" · ")}
          </p>
        )}
      </div>
    </div>
  );
}
