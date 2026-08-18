import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import Modal from "../components/Modal";
import { IconPlay, IconRefresh } from "../icons";

type CatalogModel = {
  id?: string;
  display_name?: string;
  name?: string;
  context_window?: number;
  efforts?: string[];
  default_effort?: string;
  override?: boolean;
};
type CatalogSummary = {
  source?: string;
  default_model?: string;
  model_count?: number;
  model_ids?: string[];
  models?: CatalogModel[];
  error?: string | null;
};

type CatalogRefreshResult = CatalogSummary & {
  catalog?: CatalogSummary;
};

type ModelConnectionTestResult = {
  ok: boolean;
  mode?: string;
  model_id?: string;
  request_model?: string;
  latency_ms?: number;
  status?: number | string;
  code?: string;
  detail?: string;
  usage?: unknown;
};

type ModelConnectionTestView = {
  ok: boolean;
  latencyMs?: number;
  message: string;
};

type ModelOverrideEntry = {
  context_window?: number;
  display_name?: string;
  efforts?: string[];
  default_effort?: string;
};

type PlatformSnapshot = {
  public_base_url?: string;
  gateway?: {
    base_url?: string | null;
    api_key?: string | null;
    api_key_configured?: boolean;
    api_key_fingerprint?: string | null;
    default_model?: string;
  };
  subscription?: { default_model?: string };
  runtime?: { permission_mode?: string; permission_modes?: string[] };
  ccmgr?: {
    max_live_sessions?: number;
    session_idle_ms?: number;
    idle_reap_interval_ms?: number;
  };
  rate_limit?: { enabled?: boolean; max?: number; window_sec?: number };
  isolation?: { default_mode?: string; modes?: string[] };
  upload?: { max_bytes?: number };
  gitlab?: {
    base_url?: string | null;
    project_path?: string | null;
    token?: string | null;
    token_configured?: boolean;
    token_fingerprint?: string | null;
    configured?: boolean;
  };
  workspace?: {
    quota_enabled?: boolean;
    quota_bytes?: number;
    quota_min_bytes?: number;
    quota_max_bytes?: number;
  };
  model_overrides?: Record<string, ModelOverrideEntry>;
  sources?: Record<string, string>;
  engine?: {
    mode?: string;
    ready?: boolean;
    status?: string;
    error?: string | null;
    default_model?: string | null;
    gateway_base?: string | null;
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
  };
  catalog?: CatalogSummary;
  subscription_catalog?: CatalogSummary;
  changed?: string[];
  daemons_stopped?: number;
  probe?: { ok?: boolean; error?: string | null; model_count?: number } | null;
  note?: string;
};

const PERM_LABEL: Record<string, string> = {
  ask: "ask — 每次都问",
  acceptEdits: "acceptEdits — 自动接受编辑",
  auto: "auto — 工作区内自动，出界再问",
  bypassPermissions: "bypassPermissions — 全部放行（实验室）",
};

const ISO_LABEL: Record<string, string> = {
  off: "off — 不隔离",
  os_user: "os_user — Linux 用户隔离",
  os_user_sandbox: "os_user_sandbox — 用户 + bwrap",
};

/** 推理强度档位（与 Server 端 EFFORT_LEVELS 对齐）。 */
const EFFORT_OPTIONS = ["low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_LABEL: Record<string, string> = {
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高",
};

const MODEL_CONNECTION_ERROR_LABELS: Record<string, string> = {
  AUTH_INVALID: "API Key 无效或未授权",
  AUTH_FORBIDDEN: "无权访问该模型",
  MODEL_NOT_FOUND: "模型不存在或无权使用",
  RATE_LIMITED: "上游限流，请稍后重试",
  QUOTA_EXCEEDED: "额度不足或已达到用量上限",
  ENDPOINT_NOT_FOUND: "上游不支持 Messages 接口",
  WIRE_INCOMPATIBLE: "上游 Messages 协议不兼容",
  UPSTREAM_ERROR: "上游服务异常",
  UPSTREAM_UNREACHABLE: "无法连接上游服务",
  TIMEOUT: "连接上游超时",
  INVALID_RESPONSE: "上游响应格式异常",
};

const modelConnectionErrorLabel = (code?: string, status?: number | string, detail?: string) => {
  if (code && MODEL_CONNECTION_ERROR_LABELS[code]) return MODEL_CONNECTION_ERROR_LABELS[code];
  const signature = `${status || ""} ${detail || ""}`.toLowerCase();
  const statusNumber = Number(status);
  if (statusNumber === 401 || /unauthorized|authentication|invalid[_ -]?api[_ -]?key/.test(signature)) {
    return "API Key 无效或未授权";
  }
  if (statusNumber === 403 || /forbidden|permission[_ -]?denied/.test(signature)) {
    return "无权访问该模型";
  }
  if (statusNumber === 404 || /model[_ -]?not[_ -]?found|not[_ -]?found/.test(signature)) {
    return "模型不存在或网关未配置路由";
  }
  if (statusNumber === 408 || /timeout|timed out/.test(signature)) {
    return "连接上游超时";
  }
  if (statusNumber === 429 || /rate[_ -]?limit|too many requests/.test(signature)) {
    return "上游限流，请稍后重试";
  }
  if (statusNumber >= 500 || /upstream|service[_ -]?unavailable|bad gateway/.test(signature)) {
    return "上游服务异常";
  }
  if (/network|connection|connect|fetch failed|dns|econn/.test(signature)) {
    return "无法连接上游服务";
  }
  if (/invalid[_ -]?response|parse|json/.test(signature)) {
    return "上游响应格式异常";
  }
  return "连接测试失败，请检查模型与网关配置";
};

/** 按功能域分区：连接 / 模型 / 凭证 / 账号策略 / 安全与存储 */
const TABS = [
  { id: "overview", label: "总览" },
  { id: "connection", label: "连接" },
  { id: "models", label: "模型目录" },
  { id: "claude", label: "Claude 凭证" },
  { id: "policy", label: "账号策略" },
  { id: "storage", label: "安全与存储" },
];

export default function SettingsPage() {
  const { token } = useAuth();
  const [state, setState] = useState<PlatformSnapshot | null>(null);
  const [mode, setMode] = useState("gateway");
  const [publicUrl, setPublicUrl] = useState("");
  const [gatewayUrl, setGatewayUrl] = useState("");
  const [gatewayKey, setGatewayKey] = useState("");
  const [showGatewayKey, setShowGatewayKey] = useState(false);
  const [gatewayModel, setGatewayModel] = useState("");
  const [subModel, setSubModel] = useState("");
  const [perm, setPerm] = useState("ask");
  const [iso, setIso] = useState("os_user_sandbox");
  const [ccMax, setCcMax] = useState("5");
  const [ccIdleMin, setCcIdleMin] = useState("30");
  const [ccReapSec, setCcReapSec] = useState("60");
  const [rlOn, setRlOn] = useState(true);
  const [rlMax, setRlMax] = useState("120");
  const [rlWin, setRlWin] = useState("60");
  const [uploadMaxMb, setUploadMaxMb] = useState("500");
  const [wsQuotaOn, setWsQuotaOn] = useState(false);
  const [wsQuotaMb, setWsQuotaMb] = useState("5120");
  const [gitlabUrl, setGitlabUrl] = useState("");
  const [gitlabProject, setGitlabProject] = useState("");
  const [gitlabToken, setGitlabToken] = useState("");
  const [gitlabTokenDirty, setGitlabTokenDirty] = useState(false);
  const [showGitlabToken, setShowGitlabToken] = useState(false);
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [catalogRefreshing, setCatalogRefreshing] = useState(false);
  const [catalogRefreshError, setCatalogRefreshError] = useState("");
  const [catalogRefreshedAt, setCatalogRefreshedAt] = useState<Date | null>(null);
  const [catalogRefreshSource, setCatalogRefreshSource] = useState("");
  const modelTestLock = useRef(false);
  const [testingModelId, setTestingModelId] = useState<string | null>(null);
  const [modelTestResults, setModelTestResults] = useState<
    Record<string, ModelConnectionTestView>
  >({});
  const [tab, setTab] = useState(TABS[0].id);
  // 模型目录编辑表单：editModelId 为空表示「新增」，否则为正在编辑的模型 id
  const [editModelId, setEditModelId] = useState("");
  const [editCtx, setEditCtx] = useState("");
  const [editDisplay, setEditDisplay] = useState("");
  // 推理强度自定义档位（空数组 = 不自定义，回落网关/启发式）
  const [editEfforts, setEditEfforts] = useState<string[]>([]);
  const [editDefaultEffort, setEditDefaultEffort] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [modelOpen, setModelOpen] = useState(false);
  // 统一确认弹窗（替换原生 confirm）：
  //  - pendingPolicy：默认权限切到 bypassPermissions 时，等确认后再保存
  //  - confirmClear：清除 Claude 凭证缓存
  //  - confirmDeleteModel：删除模型手动配置
  const [pendingPolicy, setPendingPolicy] = useState<Record<string, unknown> | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmDeleteModel, setConfirmDeleteModel] = useState<string | null>(null);

  const applySnapshot = (r: PlatformSnapshot) => {
    setState(r);
    setMode(r.engine?.mode || "gateway");
    setPublicUrl(r.public_base_url || "");
    setGatewayUrl(r.gateway?.base_url || "");
    setGatewayKey(r.gateway?.api_key || "");
    setGatewayModel(r.gateway?.default_model || "");
    setSubModel(r.subscription?.default_model || "");
    setPerm(r.runtime?.permission_mode || "ask");
    setIso(r.isolation?.default_mode || "os_user_sandbox");
    setCcMax(String(r.ccmgr?.max_live_sessions ?? 5));
    setCcIdleMin(String(Math.round((r.ccmgr?.session_idle_ms || 1_800_000) / 60_000)));
    setCcReapSec(String(Math.round((r.ccmgr?.idle_reap_interval_ms || 60_000) / 1000)));
    setRlOn(r.rate_limit?.enabled !== false);
    setRlMax(String(r.rate_limit?.max ?? 120));
    setRlWin(String(r.rate_limit?.window_sec ?? 60));
    const uploadBytes = r.upload?.max_bytes ?? 500 * 1024 * 1024;
    setUploadMaxMb(String(Math.round(uploadBytes / (1024 * 1024))));
    const ws = r.workspace || {};
    setWsQuotaOn(ws.quota_enabled === true);
    const wsBytes = ws.quota_bytes ?? 5 * 1024 * 1024 * 1024;
    setWsQuotaMb(String(Math.round(wsBytes / (1024 * 1024))));
    setGitlabUrl(r.gitlab?.base_url || "");
    setGitlabProject(r.gitlab?.project_path || "");
    setGitlabToken(r.gitlab?.token || "");
    setGitlabTokenDirty(false);
    setShowGitlabToken(false);
  };

  const load = async (refreshSubscription = false) => {
    if (!token) return;
    const r = await rpc<PlatformSnapshot>(token, "admin_platform_settings_get", {
      refresh_subscription: refreshSubscription,
    });
    applySnapshot(r);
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

  const catalogModels = useMemo<CatalogModel[]>(() => {
    const fromModels = state?.catalog?.models || [];
    if (fromModels.length) return fromModels;
    return (state?.catalog?.model_ids || []).map((id) => ({ id }));
  }, [state]);

  const subscriptionModels = useMemo<CatalogModel[]>(() => {
    const fromModels = state?.subscription_catalog?.models || [];
    if (fromModels.length) return fromModels;
    const ids = state?.subscription_catalog?.model_ids || [];
    if (ids.length) return ids.map((id) => ({ id }));
    return subModel ? [{ id: subModel }] : [];
  }, [state, subModel]);

  const onSetMode = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const r = await rpc<any>(token, "admin_engine_auth_set", { mode });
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

  const savePlatform = async (patch: Record<string, unknown>) => {
    if (!token) return;
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const r = await rpc<PlatformSnapshot>(token, "admin_platform_settings_set", patch);
      applySnapshot(r);
      setOk(r.note || "已保存");
      if (r.probe && r.probe.ok === false && r.probe.error) {
        setErr(`已保存，但网关探测失败：${r.probe.error}`);
      }
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  const onSaveGateway = (e: FormEvent) => {
    e.preventDefault();
    const patch: Record<string, unknown> = {
      gateway_base_url: gatewayUrl.trim(),
      gateway_default_model: gatewayModel.trim(),
      subscription_default_model: subModel.trim(),
    };
    if (gatewayKey.trim()) patch.gateway_api_key = gatewayKey.trim();
    void savePlatform(patch);
  };

  const onSavePublicUrl = (e: FormEvent) => {
    e.preventDefault();
    void savePlatform({ public_base_url: publicUrl.trim() });
  };

  const onSaveGitlab = (e: FormEvent) => {
    e.preventDefault();
    const patch: Record<string, unknown> = {
      gitlab_base_url: gitlabUrl.trim(),
      gitlab_project_path: gitlabProject.trim(),
    };
    if (gitlabTokenDirty) patch.gitlab_token = gitlabToken.trim();
    void savePlatform(patch);
  };

  /** 账号策略：默认权限/隔离 + 会话调度。bypassPermissions 需弹窗确认后再落库。 */
  const requestSavePolicy = (e: FormEvent) => {
    e.preventDefault();
    const patch: Record<string, unknown> = {
      permission_mode: perm,
      isolation_default_mode: iso,
      ccmgr_max_live_sessions: Number(ccMax),
      ccmgr_session_idle_ms: Math.round(Number(ccIdleMin) * 60_000),
      ccmgr_idle_reap_interval_ms: Math.round(Number(ccReapSec) * 1000),
    };
    if (
      perm === "bypassPermissions" &&
      state?.runtime?.permission_mode !== "bypassPermissions"
    ) {
      setPendingPolicy(patch);
      return;
    }
    void savePlatform(patch);
  };

  const onSaveStorage = (e: FormEvent) => {
    e.preventDefault();
    void savePlatform({
      rate_limit_enabled: rlOn,
      rate_limit_max: Number(rlMax),
      rate_limit_window_sec: Number(rlWin),
      upload_max_bytes: Math.round(Number(uploadMaxMb) * 1024 * 1024),
      workspace_quota_enabled: wsQuotaOn,
      workspace_quota_bytes: Math.round(Number(wsQuotaMb) * 1024 * 1024),
    });
  };

  const onSyncHost = async () => {
    if (!token) return;
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const r = await rpc<any>(token, "admin_claude_auth_sync_host");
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

  const doClear = async () => {
    if (!token) return;
    setConfirmClear(false);
    setBusy(true);
    setErr("");
    setOk("");
    try {
      await rpc(token, "admin_claude_auth_clear");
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
      const v = r.verify;
      setOk(v ? `${v.ok ? "校验通过" : "校验失败"}：${v.detail || v.kind}` : "已校验");
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  const resetModelForm = () => {
    setEditModelId("");
    setEditCtx("");
    setEditDisplay("");
    setEditEfforts([]);
    setEditDefaultEffort("");
    setEditingId(null);
    setModelOpen(false);
  };

  const startEditModel = (m: CatalogModel) => {
    const id = m.id || "";
    const ov = (m.id ? state?.model_overrides?.[m.id] : undefined) as
      | ModelOverrideEntry
      | undefined;
    setEditingId(id);
    setEditModelId(id);
    setEditCtx(m.context_window ? String(m.context_window) : "");
    setEditDisplay(m.display_name && m.display_name !== id ? m.display_name : "");
    setEditEfforts(ov?.efforts ? [...ov.efforts] : []);
    setEditDefaultEffort(ov?.default_effort ?? "");
    setModelOpen(true);
  };

  const onSaveModelOverride = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) return;
    const modelId = editModelId.trim();
    if (!modelId) {
      setErr("模型 id 必填");
      return;
    }
    const ctx = editCtx.trim();
    if (!ctx || !Number.isFinite(Number(ctx)) || Number(ctx) <= 0) {
      setErr("上下文窗口必须是正整数（token 数）");
      return;
    }
    const efforts = editEfforts.length > 0 ? editEfforts : null;
    if (editDefaultEffort && efforts && !efforts.includes(editDefaultEffort)) {
      setErr("默认档位必须包含在已选的推理强度档位里");
      return;
    }
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const r = await rpc<PlatformSnapshot>(token, "admin_model_override_set", {
        model_id: modelId,
        context_window: Number(ctx),
        display_name: editDisplay.trim() || null,
        ...(efforts ? { efforts } : {}),
        ...(editDefaultEffort ? { default_effort: editDefaultEffort } : {}),
      });
      applySnapshot(r);
      setOk(`已保存模型 ${modelId}（context window = ${Number(ctx).toLocaleString()}）`);
      resetModelForm();
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  const doDeleteModelOverride = async (modelId: string) => {
    if (!token) return;
    setConfirmDeleteModel(null);
    setBusy(true);
    setErr("");
    setOk("");
    try {
      const r = await rpc<PlatformSnapshot>(token, "admin_model_override_delete", {
        model_id: modelId,
      });
      applySnapshot(r);
      setOk(`已删除模型 ${modelId} 的手动配置`);
      resetModelForm();
    } catch (ex: any) {
      setErr(ex.message || String(ex));
    } finally {
      setBusy(false);
    }
  };

  const onRefreshModelCatalog = async () => {
    if (!token || catalogRefreshing) return;
    setCatalogRefreshing(true);
    setCatalogRefreshError("");
    try {
      const result = await rpc<CatalogRefreshResult>(token, "admin_model_catalog_refresh");
      const catalog = result.catalog || result;
      if (!catalog || (!Array.isArray(catalog.models) && !Array.isArray(catalog.model_ids))) {
        throw new Error("刷新结果未包含模型目录");
      }
      const refreshedCatalog: CatalogSummary = {
        ...catalog,
        model_count: catalog.model_count ?? catalog.models?.length ?? catalog.model_ids?.length ?? 0,
        model_ids: catalog.model_ids ?? catalog.models?.map((model) => model.id || "").filter(Boolean),
      };
      setState((current) =>
        current ? { ...current, catalog: refreshedCatalog } : { catalog: refreshedCatalog },
      );
      setCatalogRefreshSource(refreshedCatalog.source || result.source || "未知来源");
      const refreshError = refreshedCatalog.error || result.error;
      if (refreshError) {
        setCatalogRefreshedAt(null);
        setCatalogRefreshError(`上游刷新失败，已保留可用目录：${refreshError}`);
      } else {
        setCatalogRefreshedAt(new Date());
      }
    } catch (ex: any) {
      setCatalogRefreshError(ex.message || String(ex));
    } finally {
      setCatalogRefreshing(false);
    }
  };

  const onTestModelConnection = async (modelId: string) => {
    if (!token || modelTestLock.current || !modelId) return;
    modelTestLock.current = true;
    setTestingModelId(modelId);
    setModelTestResults((current) => {
      const next = { ...current };
      delete next[modelId];
      return next;
    });
    try {
      const result = await rpc<ModelConnectionTestResult>(
        token,
        "admin_model_connection_test",
        { model_id: modelId },
      );
      setModelTestResults((current) => ({
        ...current,
        [modelId]: {
          ok: result.ok,
          latencyMs: result.latency_ms,
          message: result.ok
            ? "连接成功"
            : modelConnectionErrorLabel(result.code, result.status, result.detail),
        },
      }));
    } catch (ex: any) {
      setModelTestResults((current) => ({
        ...current,
        [modelId]: {
          ok: false,
          message: modelConnectionErrorLabel(undefined, undefined, ex?.message || String(ex)),
        },
      }));
    } finally {
      modelTestLock.current = false;
      setTestingModelId(null);
    }
  };

  const engine = state?.engine;
  const sub = engine?.subscription;
  const src = state?.sources || {};

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">设置</h1>
          <p className="page-desc">
            连接、模型、凭证、账号策略与存储策略在这里改，写入数据库后立即生效，不必改 env / 重启容器。
            网关 API Key 可回显、可复制。
          </p>
        </div>
      </div>

      {err && <p className="err">{err}</p>}
      {ok && <p className="ok">{ok}</p>}

      <nav className="tabs" role="tablist">
        {TABS.map((t) => (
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

      {tab === "overview" && (
        <div className="panel">
          <h3>当前状态</h3>
          {!state ? (
            <p className="muted">加载中…</p>
          ) : (
            <div className="row" style={{ gap: "2rem" }}>
              <div>
                <div className="muted">模式</div>
                <div style={{ display: "flex", alignItems: "center", gap: ".5rem", marginTop: ".2rem" }}>
                  <strong>{engine?.mode}</strong>
                  {engine?.ready ? (
                    <span className="badge ok">ready</span>
                  ) : (
                    <span className="badge danger">{engine?.status || "error"}</span>
                  )}
                </div>
              </div>
              <div>
                <div className="muted">默认模型</div>
                <div style={{ marginTop: ".2rem" }}>{engine?.default_model || "—"}</div>
              </div>
              <div>
                <div className="muted">模型目录</div>
                <div style={{ marginTop: ".2rem" }}>
                  {state.catalog?.source || "—"} · {state.catalog?.model_count ?? 0} 个
                </div>
              </div>
              <div>
                <div className="muted">对外地址</div>
                <div style={{ marginTop: ".2rem" }}>{state.public_base_url || "—"}</div>
              </div>
              {state.gateway?.base_url && (
                <div>
                  <div className="muted">网关</div>
                  <div style={{ marginTop: ".2rem" }}>{state.gateway.base_url}</div>
                </div>
              )}
              {engine?.error && <div className="err">{engine.error}</div>}
            </div>
          )}
          {state?.catalog?.model_ids && state.catalog.model_ids.length > 0 && (
            <p className="muted" style={{ marginTop: ".75rem", wordBreak: "break-all" }}>
              ids: {state.catalog.model_ids.join(", ")}
            </p>
          )}
        </div>
      )}

      {tab === "connection" && (
        <>
          <div className="panel">
            <h3>认证模式</h3>
            <form onSubmit={onSetMode}>
              <div className="row">
                <label>
                  认证模式
                  <select value={mode} onChange={(e) => setMode(e.target.value)} disabled={busy}>
                    <option value="gateway">gateway — 开发网关</option>
                    <option value="claude_subscription">claude_subscription — 直连 Anthropic OAuth</option>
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
              切换模式会停止现有 cc-mgr daemon；下次会话按新模式拉起。认证所需的订阅凭证见「Claude 凭证」页签。
            </p>
          </div>

          <div className="panel">
            <h3>网关连接</h3>
            <form onSubmit={onSaveGateway}>
              <div className="row">
                <label style={{ flex: 1, minWidth: 280 }}>
                  网关 Base URL
                  <input
                    value={gatewayUrl}
                    onChange={(e) => setGatewayUrl(e.target.value)}
                    placeholder="http://10.0.9.221:3000"
                    style={{ width: "100%" }}
                  />
                </label>
                <label style={{ flex: 1, minWidth: 240 }}>
                  网关 API Key
                  <span style={{ display: "flex", gap: ".4rem", alignItems: "center" }}>
                    <input
                      type={showGatewayKey ? "text" : "password"}
                      autoComplete="off"
                      spellCheck={false}
                      value={gatewayKey}
                      onChange={(e) => setGatewayKey(e.target.value)}
                      placeholder="未配置，粘贴后保存"
                      style={{ width: "100%" }}
                    />
                    <button
                      type="button"
                      className="secondary"
                      disabled={!gatewayKey}
                      onClick={() => setShowGatewayKey((v) => !v)}
                    >
                      {showGatewayKey ? "隐藏" : "显示"}
                    </button>
                  </span>
                </label>
              </div>
              <div className="row" style={{ marginTop: ".75rem" }}>
                <label>
                  网关默认模型
                  <input
                    list="awb-gateway-models"
                    value={gatewayModel}
                    onChange={(e) => setGatewayModel(e.target.value)}
                    placeholder="deepseek-v4-flash"
                  />
                  <datalist id="awb-gateway-models">
                    {catalogModels.map((m) => (
                      <option key={m.id} value={m.id || ""}>
                        {m.display_name || m.name || m.id}
                      </option>
                    ))}
                  </datalist>
                </label>
                <label>
                  订阅默认模型
                  <select value={subModel} onChange={(e) => setSubModel(e.target.value)} disabled={busy}>
                    {subscriptionModels.map((m) => (
                      <option key={m.id} value={m.id || ""}>
                        {m.display_name && m.display_name !== m.id
                          ? `${m.display_name} (${m.id})`
                          : m.id}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="submit" disabled={busy}>
                  保存网关 / 模型
                </button>
              </div>
              <p className="muted" style={{ marginTop: ".65rem" }}>
                来源：网关 {src.gateway_base_url || "—"} · Key {src.gateway_api_key || "—"} · 模型{" "}
                {src.gateway_default_model || "—"}。订阅目录{" "}
                {state?.subscription_catalog?.source || "—"} ·{" "}
                {state?.subscription_catalog?.model_count ?? 0} 个（官方 /v1/models，失败才回落静态表）。
                已配置时会回显当前 Key；清空并保存表示不改已有值。
              </p>
            </form>
          </div>

          <div className="panel">
            <h3>对外访问地址</h3>
            <form onSubmit={onSavePublicUrl}>
              <div className="row">
                <label style={{ flex: 1, minWidth: 280 }}>
                  public_base_url
                  <input
                    value={publicUrl}
                    onChange={(e) => setPublicUrl(e.target.value)}
                    placeholder="https://awb.example.com"
                    style={{ width: "100%" }}
                  />
                </label>
                <button type="submit" disabled={busy}>
                  保存地址
                </button>
              </div>
              <p className="muted" style={{ marginTop: ".55rem" }}>
                发给用户的登录信息、桌面端「服务器地址」用这个。来源 {src.public_base_url || "—"}。
              </p>
            </form>
          </div>

          <div className="panel">
            <h3>GitLab 反馈（业务主仓）</h3>
            <form onSubmit={onSaveGitlab}>
              <div className="row">
                <label style={{ flex: 1, minWidth: 280 }}>
                  GitLab 地址
                  <input
                    value={gitlabUrl}
                    onChange={(e) => setGitlabUrl(e.target.value)}
                    placeholder="https://git.example.com"
                    style={{ width: "100%" }}
                  />
                </label>
                <label style={{ flex: 1, minWidth: 240 }}>
                  项目路径
                  <input
                    value={gitlabProject}
                    onChange={(e) => setGitlabProject(e.target.value)}
                    placeholder="group/repo"
                    style={{ width: "100%" }}
                  />
                </label>
              </div>
              <div className="row" style={{ marginTop: ".75rem" }}>
                <label style={{ flex: 1, minWidth: 280 }}>
                  Project Access Token
                  <span style={{ display: "flex", gap: ".4rem", alignItems: "center" }}>
                    <input
                      type={showGitlabToken ? "text" : "password"}
                      autoComplete="off"
                      spellCheck={false}
                      value={gitlabToken}
                      onChange={(e) => {
                        setGitlabToken(e.target.value);
                        setGitlabTokenDirty(true);
                      }}
                      placeholder={
                        state?.gitlab?.token_configured
                          ? `已配置 ${state.gitlab.token_fingerprint || ""}`.trim()
                          : "未配置，粘贴后保存"
                      }
                      style={{ width: "100%" }}
                    />
                    <button
                      type="button"
                      className="secondary"
                      disabled={!gitlabToken}
                      onClick={() => setShowGitlabToken((v) => !v)}
                    >
                      {showGitlabToken ? "隐藏" : "显示"}
                    </button>
                  </span>
                </label>
                <button type="submit" disabled={busy}>
                  保存 GitLab
                </button>
              </div>
              <p className="muted" style={{ marginTop: ".65rem" }}>
                桌面 /issue 与「问题反馈」打业务主仓。GitLab 项目 Bot 代提，operator
                身份盖在 issue 上。迁内网只改地址，不用改代码。来源 {src.gitlab_base_url || "—"} ·
                项目 {src.gitlab_project_path || "—"} · Token {src.gitlab_token || "—"}。
                {state?.gitlab?.configured ? " 已就绪。" : " 三项都配齐后才可用。"}
              </p>
            </form>
          </div>
        </>
      )}

      {tab === "models" && (
        <div className="panel">
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <h3>模型目录</h3>
            <button
              type="button"
              className="secondary"
              title="刷新模型目录"
              aria-label="刷新模型目录"
              disabled={catalogRefreshing}
              onClick={() => void onRefreshModelCatalog()}
            >
              <IconRefresh />
              {catalogRefreshing ? "刷新中…" : "刷新模型目录"}
            </button>
          </div>
          <p className="muted" style={{ marginBottom: ".5rem" }}>
            网关模式下列表来自网关 <code>/v1/models</code>（来源{" "}
            {state?.catalog?.source || "—"} · {state?.catalog?.model_count ?? 0} 个）。
            可手动覆盖每个模型的上下文窗口 / 显示名，或添加网关未上报的模型 id。
            配置写库后立即生效：桌面模型选择器、会话上下文环、以及 Claude Code
            运行时的 <code>[1m]</code> 窗口后缀都按此值走。
          </p>
          <p className="model-test-notice">
            测试连接会向所选模型发送一次最小真实请求，产生少量真实 token 消耗。
          </p>
          {catalogRefreshedAt && !catalogRefreshError && (
            <p className="ok">
              刷新成功 · {catalogRefreshedAt.toLocaleString("zh-CN", { hour12: false })} · 来源 {catalogRefreshSource}
            </p>
          )}
          {catalogRefreshError && <p className="err">刷新模型目录失败：{catalogRefreshError}</p>}
          {state?.catalog?.error && <p className="err">{state.catalog.error}</p>}

          <div className="table-wrap" style={{ marginTop: ".6rem" }}>
            <table>
              <thead>
                <tr>
                  <th>模型 id</th>
                  <th>显示名</th>
                  <th>上下文窗口</th>
                  <th>推理强度</th>
                  <th>来源</th>
                  <th>连接状态</th>
                  <th style={{ width: 250 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {catalogModels.length === 0 && (
                  <tr>
                    <td colSpan={7} className="muted">
                      {state?.catalog ? "目录为空" : "加载中…"}
                    </td>
                  </tr>
                )}
                {catalogModels.map((m) => {
                  const id = m.id || "";
                  const isEditing = editingId === id;
                  const overridden = m.override || Boolean(state?.model_overrides?.[id]);
                  const efforts = m.efforts && m.efforts.length > 0 ? m.efforts : null;
                  const isTesting = testingModelId === id;
                  const testResult = modelTestResults[id];
                  return (
                    <tr key={id}>
                      <td style={{ fontWeight: 600 }}>{id}</td>
                      <td>{m.display_name && m.display_name !== id ? m.display_name : "—"}</td>
                      <td>
                        {m.context_window ? Number(m.context_window).toLocaleString() : "—"}
                        {overridden && <span className="badge ok" style={{ marginLeft: ".5rem" }}>已覆盖</span>}
                      </td>
                      <td>
                        {efforts ? (
                          <>
                            {efforts.map((e) => EFFORT_LABEL[e] ?? e).join(" / ")}
                            {m.default_effort && (
                              <span className="muted" style={{ marginLeft: ".4rem" }}>
                                默认 {EFFORT_LABEL[m.default_effort] ?? m.default_effort}
                              </span>
                            )}
                          </>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="muted">
                        {overridden
                          ? "手动配置"
                          : state?.catalog?.source === "gateway"
                            ? "网关"
                            : state?.catalog?.source || "—"}
                      </td>
                      <td className="model-test-status" aria-live="polite">
                        {isTesting ? (
                          <span className="badge warn">测试中</span>
                        ) : testResult ? (
                          <span className={testResult.ok ? "model-test-result ok" : "model-test-result err"}>
                            <span className={`badge ${testResult.ok ? "ok" : "danger"}`}>
                              {testResult.ok ? "成功" : "失败"}
                            </span>
                            <span>{testResult.message}</span>
                            {Number.isFinite(testResult.latencyMs) && (
                              <span className="muted">{testResult.latencyMs} ms</span>
                            )}
                          </span>
                        ) : (
                          <span className="muted">未测试</span>
                        )}
                      </td>
                      <td>
                        <div className="model-row-actions">
                          <button
                            type="button"
                            className="secondary sm"
                            disabled={busy || Boolean(testingModelId) || !id}
                            onClick={() => void onTestModelConnection(id)}
                            title="发送最小真实请求测试连接"
                          >
                            <IconPlay />
                            {isTesting ? "测试中…" : "测试"}
                          </button>
                          <button
                            type="button"
                            className="secondary sm"
                            disabled={busy}
                            onClick={() => startEditModel(m)}
                          >
                            {isEditing ? "编辑中…" : "编辑"}
                          </button>
                          {overridden && (
                            <button
                              type="button"
                              className="danger sm"
                              disabled={busy}
                              onClick={() => setConfirmDeleteModel(id)}
                            >
                              删除配置
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="row" style={{ marginTop: "1rem" }}>
            <button type="button" onClick={() => setModelOpen(true)}>
              添加 / 覆盖模型
            </button>
          </div>
          <p className="muted" style={{ marginTop: ".55rem" }}>
            上下文窗口会传导到 Claude Code 运行时：≥ 1,000,000 的模型自动追加{" "}
            <code>[1m]</code> 后缀，compaction 与上下文环按实际窗口计算；未配置时沿用
            已知表 / 网关上报值。
          </p>
        </div>
      )}

      {tab === "claude" && (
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
              {sub.subscription_type && <span className="muted">type={sub.subscription_type}</span>}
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
              <button type="button" className="danger" disabled={busy} onClick={() => setConfirmClear(true)}>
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
      )}

      {tab === "policy" && (
        <>
          <div className="panel">
            <h3>权限与隔离</h3>
            <form onSubmit={requestSavePolicy}>
              <div className="row">
                <label>
                  默认权限模式
                  <select value={perm} onChange={(e) => setPerm(e.target.value)} disabled={busy}>
                    {(state?.runtime?.permission_modes || Object.keys(PERM_LABEL)).map((id) => (
                      <option key={id} value={id}>
                        {PERM_LABEL[id] || id}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  新账号默认隔离
                  <select value={iso} onChange={(e) => setIso(e.target.value)} disabled={busy}>
                    {(state?.isolation?.modes || Object.keys(ISO_LABEL)).map((id) => (
                      <option key={id} value={id}>
                        {ISO_LABEL[id] || id}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="row" style={{ marginTop: ".85rem", borderTop: "1px solid rgba(128,128,128,.25)", paddingTop: ".85rem" }}>
                <label>
                  每账号并发会话
                  <input type="number" min={1} max={100} value={ccMax} onChange={(e) => setCcMax(e.target.value)} />
                </label>
                <label>
                  空闲挂断（分钟）
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    value={ccIdleMin}
                    onChange={(e) => setCcIdleMin(e.target.value)}
                  />
                </label>
                <label>
                  回收间隔（秒）
                  <input
                    type="number"
                    min={1}
                    max={3600}
                    value={ccReapSec}
                    onChange={(e) => setCcReapSec(e.target.value)}
                  />
                </label>
                <button type="submit" disabled={busy}>
                  保存账号策略
                </button>
              </div>
            </form>
          </div>
        </>
      )}

      {tab === "storage" && (
        <>
          <div className="panel">
            <h3>请求限流</h3>
            <form onSubmit={onSaveStorage}>
              <div className="row">
                <label style={{ flexDirection: "row", alignItems: "center", gap: ".45rem" }}>
                  <input type="checkbox" checked={rlOn} onChange={(e) => setRlOn(e.target.checked)} />
                  启用 RPC 限流
                </label>
                <label>
                  窗口内最大请求
                  <input type="number" min={1} max={10000} value={rlMax} onChange={(e) => setRlMax(e.target.value)} />
                </label>
                <label>
                  窗口秒数
                  <input type="number" min={1} max={3600} value={rlWin} onChange={(e) => setRlWin(e.target.value)} />
                </label>
              </div>
              <div className="row" style={{ marginTop: ".85rem", borderTop: "1px solid rgba(128,128,128,.25)", paddingTop: ".85rem" }}>
                <label>
                  文件上传大小上限（MB）
                  <input
                    type="number"
                    min={1}
                    max={10240}
                    value={uploadMaxMb}
                    onChange={(e) => setUploadMaxMb(e.target.value)}
                    style={{ width: "7rem" }}
                  />
                </label>
                <span style={{ opacity: ".75", fontSize: ".9em" }}>
                  作用于项目导入 / 文件浏览器上传 / 附件上传
                </span>
              </div>
              <div className="row" style={{ marginTop: ".85rem", borderTop: "1px solid rgba(128,128,128,.25)", paddingTop: ".85rem" }}>
                <label style={{ flexDirection: "row", alignItems: "center", gap: ".45rem" }}>
                  <input
                    type="checkbox"
                    checked={wsQuotaOn}
                    onChange={(e) => setWsQuotaOn(e.target.checked)}
                  />
                  启用个人工作区磁盘配额
                </label>
                <label>
                  每账号默认配额（MB）
                  <input
                    type="number"
                    min={0}
                    max={1048576}
                    value={wsQuotaMb}
                    onChange={(e) => setWsQuotaMb(e.target.value)}
                    style={{ width: "7rem" }}
                  />
                </label>
                <span style={{ opacity: ".75", fontSize: ".9em" }}>
                  0 = 不限。超限后上传/写盘被拒、新会话无法启动，终端降为只读；每个账号可在「账号详情 → 工作区」单独覆盖
                </span>
              </div>
              <div className="row" style={{ marginTop: ".85rem" }}>
                <button type="submit" disabled={busy}>
                  保存存储策略
                </button>
              </div>
            </form>
          </div>
        </>
      )}

      {/* ── 模型目录：添加 / 覆盖 弹窗 ── */}
      <Modal
        open={modelOpen}
        title={editingId ? `编辑模型 ${editingId}` : "添加 / 覆盖模型"}
        onClose={resetModelForm}
        footer={
          <>
            <button type="button" className="secondary" onClick={resetModelForm} disabled={busy}>
              取消
            </button>
            <button
              type="submit"
              form="model-override-form"
              disabled={busy || !editModelId.trim() || !editCtx.trim()}
            >
              {busy ? "保存中…" : editingId ? "保存修改" : "保存"}
            </button>
          </>
        }
      >
        <form id="model-override-form" onSubmit={onSaveModelOverride}>
          <div className="row">
            <label style={{ flex: 1, minWidth: 240 }}>
              模型 id
              <input
                autoFocus
                value={editModelId}
                onChange={(e) => setEditModelId(e.target.value)}
                disabled={Boolean(editingId)}
                placeholder="deepseek-v4-flash / 任意网关可路由 id"
              />
            </label>
            <label>
              上下文窗口（token）
              <input
                type="number"
                min={1000}
                max={10000000}
                value={editCtx}
                onChange={(e) => setEditCtx(e.target.value)}
                placeholder="1000000"
                style={{ width: "9rem" }}
              />
            </label>
            <label>
              显示名（可选）
              <input
                value={editDisplay}
                onChange={(e) => setEditDisplay(e.target.value)}
                placeholder="DeepSeek V4 Flash"
                style={{ width: "14rem" }}
              />
            </label>
          </div>
          <div className="row" style={{ marginTop: ".6rem" }}>
            <label style={{ flex: 1, minWidth: 280 }}>
              推理强度档位（可选）
              <span className="muted" style={{ display: "block", fontSize: "12px" }}>
                不勾选 = 不自定义，沿用网关上报 / 模型启发式默认
              </span>
              <div className="row" style={{ gap: ".4rem", flexWrap: "wrap", marginTop: ".3rem" }}>
                {EFFORT_OPTIONS.map((e) => {
                  const on = editEfforts.includes(e);
                  return (
                    <label
                      key={e}
                      className="checkbox-inline"
                      style={{ whiteSpace: "nowrap" }}
                    >
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() =>
                          setEditEfforts(
                            on ? editEfforts.filter((x) => x !== e) : [...editEfforts, e],
                          )
                        }
                      />
                      {EFFORT_LABEL[e]}
                    </label>
                  );
                })}
              </div>
            </label>
            <label>
              默认档位（可选）
              <select
                value={editDefaultEffort}
                onChange={(e) => setEditDefaultEffort(e.target.value)}
                style={{ width: "9rem" }}
              >
                <option value="">自动（默认高）</option>
                {EFFORT_OPTIONS.map((e) => (
                  <option key={e} value={e} disabled={editEfforts.length > 0 && !editEfforts.includes(e)}>
                    {EFFORT_LABEL[e]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </form>
      </Modal>

      {/* ── 统一确认弹窗（替换原生 confirm）── */}
      <ConfirmDialog
        open={pendingPolicy !== null}
        title="切换默认权限为 bypassPermissions？"
        body={<p className="muted">bypassPermissions 会放行全部工具权限，确定作为平台默认？</p>}
        confirmLabel="确认切换"
        danger
        busy={busy}
        onConfirm={() => {
          const p = pendingPolicy;
          setPendingPolicy(null);
          if (p) void savePlatform(p);
        }}
        onCancel={() => setPendingPolicy(null)}
      />
      <ConfirmDialog
        open={confirmClear}
        title="清除平台缓存的 Claude 订阅凭证？"
        body={
          <p className="muted">
            主机 ~/.claude 登录本身不会删；下次会话会自动重新同步。
          </p>
        }
        confirmLabel="清除"
        danger
        busy={busy}
        onConfirm={doClear}
        onCancel={() => setConfirmClear(false)}
      />
      <ConfirmDialog
        open={confirmDeleteModel !== null}
        title={`删除模型 ${confirmDeleteModel || ""} 的手动配置？`}
        body={<p className="muted">删除后恢复为网关上报 / 已知表的默认值。</p>}
        confirmLabel="删除配置"
        danger
        busy={busy}
        onConfirm={() => {
          if (confirmDeleteModel) void doDeleteModelOverride(confirmDeleteModel);
        }}
        onCancel={() => setConfirmDeleteModel(null)}
      />
    </div>
  );
}
