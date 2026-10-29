// 平台设置：概况 / 对外访问 / 认证方式 / GitLab 反馈 / 会话与工作区。
// 模型目录在 /models，分组在 /model-groups，额度在 /quotas。客户端设置页同款布局，当前分区写在 ?section=。
// 所有分区共用一份表单：改了哪儿左边导航就亮个点，底部浮条统一「放弃 / 保存」，只提交改过的字段。
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { listClientReleases, MODEL_ENGINE_LABELS, MODEL_ENGINES, type ClientRelease, type ControlSettings, type ControlSettingsPatch, type ModelEngine } from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import { EmptyState, ErrorBar, RelTime, SettingsRow, StatusDot, Switch } from "../components/ui";
import { IconRefresh } from "../icons";
import { enumLabel } from "../labels";
import {
  AUTH_LABELS,
  Note,
  Sec,
  SetLayout,
  engineCatalogView,
  errorMessage,
  notifyErr,
  saveSettings,
  savedAuthModes,
  useControlSettings,
  useSection,
} from "./models/common";

const ITEMS = [
  { id: "overview", label: "概况" },
  { id: "access", label: "对外访问" },
  { id: "auth", label: "认证方式" },
  { id: "gitlab", label: "GitLab 反馈" },
  { id: "session", label: "会话与工作区" },
] as const;
type SectionId = (typeof ITEMS)[number]["id"];

type FormState = {
  publicUrl: string;
  authMode: string;
  // Codex 的认证模式单独一维：Claude 走订阅、Codex 走网关要能同时成立。
  codexAuthMode: string;
  gatewayUrl: string;
  gatewayKey: string;
  /** 点了「清除」、保存时才真正清掉 */
  clearGatewayKey: boolean;
  sessionIdleMinutes: string;
  uploadMaxMb: string;
  uploadSshEnabled: boolean;
  workspaceQuotaEnabled: boolean;
  workspaceQuotaMb: string;
  gitlabUrl: string;
  gitlabProject: string;
  gitlabToken: string;
  clearGitlabToken: boolean;
};

function toForm(settings: ControlSettings | null): FormState {
  const modes = savedAuthModes(settings);
  return {
    publicUrl: settings?.public_base_url || "",
    authMode: modes.claude,
    codexAuthMode: modes.codex,
    gatewayUrl: settings?.gateway?.base_url || "",
    gatewayKey: "",
    clearGatewayKey: false,
    sessionIdleMinutes: String(Math.round((settings?.session_policy?.idle_ms ?? 1_800_000) / 60_000)),
    uploadMaxMb: String(Math.round((settings?.upload?.max_bytes ?? 500 * 1024 * 1024) / 1024 / 1024)),
    uploadSshEnabled: settings?.upload?.ssh_enabled === true,
    workspaceQuotaEnabled: settings?.workspace?.quota_enabled === true,
    workspaceQuotaMb: String(Math.round((settings?.workspace?.quota_bytes ?? 5 * 1024 * 1024 * 1024) / 1024 / 1024)),
    gitlabUrl: settings?.gitlab?.base_url || "",
    gitlabProject: settings?.gitlab?.project_path || "",
    gitlabToken: "",
    clearGitlabToken: false,
  };
}

const SECTION_KEYS: Record<Exclude<SectionId, "overview">, (keyof FormState)[]> = {
  access: ["publicUrl", "gatewayUrl", "gatewayKey", "clearGatewayKey"],
  auth: ["authMode", "codexAuthMode"],
  gitlab: ["gitlabUrl", "gitlabProject", "gitlabToken", "clearGitlabToken"],
  session: ["sessionIdleMinutes", "uploadMaxMb", "uploadSshEnabled", "workspaceQuotaEnabled", "workspaceQuotaMb"],
};

function positiveNumber(value: string, label: string): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${label}必须大于 0`);
  return number;
}

/** 密钥输入：不回显原文，已配置时只显示「已配置 · 指纹」；留空保存不覆盖。 */
function SecretInput({
  value,
  configured,
  clearing,
  onChange,
  onClear,
  onUndoClear,
  label,
}: {
  value: string;
  configured: boolean;
  /** 已点清除，等保存 */
  clearing: boolean;
  onChange: (v: string) => void;
  onClear: () => void;
  onUndoClear: () => void;
  label: string;
}) {
  const [show, setShow] = useState(false);
  if (clearing) {
    return (
      <div className="srow-secret">
        <span className="muted">保存后清除</span>
        <button type="button" className="secondary" onClick={onUndoClear}>撤销</button>
      </div>
    );
  }
  return (
    <div className="srow-secret">
      <input type={show ? "text" : "password"} autoComplete="off" aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} placeholder={configured ? "填写新值以更换" : "未配置"} />
      <button type="button" className="secondary" disabled={!value} onClick={() => setShow((v) => !v)}>{show ? "隐藏" : "显示"}</button>
      {configured && <button type="button" className="danger" onClick={onClear}>清除</button>}
    </div>
  );
}

const secretDesc = (configured?: boolean, fingerprint?: string | null) => (configured ? `已配置 · 指纹 ${fingerprint || "-"}` : "未配置");

/** 有未保存修改时：关标签页 / 刷新弹浏览器提示；点站内链接弹确认。
 *  ponytail: 路由是 BrowserRouter（没有 useBlocker），命令面板跳转和浏览器后退拦不到；换 data router 后可改用 useBlocker。 */
function useLeaveGuard(dirty: boolean) {
  const navigate = useNavigate();
  const [target, setTarget] = useState<string | null>(null);
  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const a = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || (a.target && a.target !== "_self") || a.origin !== window.location.origin) return;
      if (a.pathname === window.location.pathname && a.search === window.location.search) return;
      event.preventDefault();
      event.stopPropagation();
      setTarget((a.pathname.replace(/^\/admin(?=\/|$)/, "") || "/") + a.search + a.hash);
    };
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty]);
  return {
    pending: target !== null,
    stay: () => setTarget(null),
    leave: () => {
      const to = target;
      setTarget(null);
      if (to) navigate(to);
    },
  };
}

export default function SettingsPage() {
  const { token } = useAuth();
  const [section, setSection] = useSection(ITEMS.map((item) => item.id), "overview" as SectionId);
  const { settings, setSettings, loadError, loading, reload } = useControlSettings(token);
  const [form, setForm] = useState<FormState>(() => toForm(null));
  const [busy, setBusy] = useState(false);
  const [confirmClearSecret, setConfirmClearSecret] = useState<"gateway" | "gitlab" | null>(null);
  const [release, setRelease] = useState<ClientRelease | null>(null);
  const [releaseError, setReleaseError] = useState("");

  // 设置重新读到 / 保存成功后，表单回到服务端的值。
  useEffect(() => {
    setForm(toForm(settings));
  }, [settings]);

  const loadRelease = useCallback(async () => {
    if (!token) return;
    try {
      const result = await listClientReleases(token);
      setRelease(result.items?.find((item) => item.version === result.current_version) || null);
      setReleaseError("");
    } catch (error) {
      setReleaseError(`发版信息读取失败：admin_client_release_list · ${errorMessage(error)}`);
    }
  }, [token]);
  useEffect(() => {
    void loadRelease();
  }, [loadRelease]);

  const saved = useMemo(() => toForm(settings), [settings]);
  const setField = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((current) => ({ ...current, [key]: value }));

  // 密钥字段：只有真输入了新值才算改动，留空不覆盖
  const keyChanged = (key: keyof FormState) => {
    if (key === "gatewayKey") return form.gatewayKey.trim() !== "";
    if (key === "gitlabToken") return form.gitlabToken.trim() !== "";
    return form[key] !== saved[key];
  };
  const sectionDirty = (id: keyof typeof SECTION_KEYS) => SECTION_KEYS[id].some(keyChanged);
  const dirtyMap = { access: sectionDirty("access"), auth: sectionDirty("auth"), gitlab: sectionDirty("gitlab"), session: sectionDirty("session") };
  const dirty = Object.values(dirtyMap).some(Boolean);
  const guard = useLeaveGuard(dirty);

  // 只提交改动过的分区：改对外地址不会连带让网关目录 / 档位探测失效。
  const buildPatch = (): { patch: ControlSettingsPatch; success: string } => {
    const patch: ControlSettingsPatch = {};
    if (form.publicUrl !== saved.publicUrl) patch.public_base_url = form.publicUrl.trim();
    if (form.gatewayUrl !== saved.gatewayUrl) patch.gateway_base_url = form.gatewayUrl.trim();
    if (keyChanged("gatewayKey") && !form.clearGatewayKey) patch.gateway_api_key = form.gatewayKey.trim();
    if (form.clearGatewayKey) patch.clear_gateway_api_key = true;
    if (dirtyMap.auth) {
      patch.auth_mode = form.authMode;
      patch.codex_auth_mode = form.codexAuthMode;
    }
    if (form.gitlabUrl !== saved.gitlabUrl || form.gitlabProject !== saved.gitlabProject) {
      patch.gitlab_base_url = form.gitlabUrl.trim();
      patch.gitlab_project_path = form.gitlabProject.trim();
    }
    if (keyChanged("gitlabToken") && !form.clearGitlabToken) patch.gitlab_token = form.gitlabToken.trim();
    if (form.clearGitlabToken) patch.clear_gitlab_token = true;
    if (dirtyMap.session) {
      patch.sessions_idle_ms = Math.round(positiveNumber(form.sessionIdleMinutes, "会话闲置回收时长") * 60_000);
      patch.upload_max_bytes = Math.round(positiveNumber(form.uploadMaxMb, "上传上限") * 1024 * 1024);
      patch.upload_ssh_enabled = form.uploadSshEnabled;
      patch.workspace_quota_enabled = form.workspaceQuotaEnabled;
      patch.workspace_quota_bytes = Math.round(Number(form.workspaceQuotaMb) * 1024 * 1024);
    }
    return { patch, success: dirtyMap.auth ? "设置已保存。认证方式变了，到「模型目录」刷新对应引擎的目录" : "设置已保存" };
  };

  const save = async () => {
    if (!token || !dirty) return;
    let built: ReturnType<typeof buildPatch>;
    try {
      built = buildPatch();
    } catch (validationError) {
      notifyErr(errorMessage(validationError));
      return;
    }
    setBusy(true);
    const result = await saveSettings(token, built.patch, built.success);
    if (result) setSettings(result);
    setBusy(false);
  };

  const discard = () => setForm(toForm(settings));

  const modes = savedAuthModes(settings);
  const authModes = settings?.auth?.modes?.length ? settings.auth.modes : ["gateway", "claude_subscription"];
  // 概况里的目录状态：数据来自 settings.catalog / settings.codex_catalog 及各自的 *_meta
  const catalogMetaOf = (engine: ModelEngine) => (engine === "codex" ? settings?.codex_catalog_meta : settings?.catalog_meta);
  const catalogOf = (engine: ModelEngine) => (engine === "codex" ? settings?.codex_catalog : settings?.catalog);
  const catalogRow = (engine: ModelEngine) => {
    const view = engineCatalogView(settings, engine);
    const meta = catalogMetaOf(engine);
    const source = catalogOf(engine)?.source;
    if (view.mismatch) return <StatusDot tone="warn">需要刷新 · 目录与当前认证模式不一致</StatusDot>;
    if (view.pending || meta?.loading) return <StatusDot tone="warn">正在后台获取</StatusDot>;
    if (!view.hasCatalog) return <StatusDot tone="warn">需要刷新 · 还没有目录</StatusDot>;
    return (
      <StatusDot tone={meta?.stale || meta?.last_error ? "warn" : "ok"}>
        {enumLabel(source, "-")} · {view.models.length} 个{meta?.fetched_at && <> · <RelTime value={meta.fetched_at} /></>}
      </StatusDot>
    );
  };
  const releaseTopics = release ? (release.contentByLocale || release.content_by_locale)?.["zh-CN"]?.topics || [] : [];
  const engineReady = Boolean(settings?.engine?.ready);
  const engineStatus = settings?.engine?.status;
  const authChanged = (engine: ModelEngine) => (engine === "codex" ? form.codexAuthMode !== saved.codexAuthMode : form.authMode !== saved.authMode);

  return (
    <SetLayout title="平台设置" items={ITEMS.map((item) => ({ ...item, dirty: item.id !== "overview" && dirtyMap[item.id] }))} section={section} onSection={setSection}>
      {loadError && <ErrorBar onRetry={() => void reload()}>{loadError}</ErrorBar>}

      {section === "overview" && (
        <>
          <Sec
            title="当前状态"
            actions={
              <button type="button" className="secondary" disabled={loading || dirty} title={dirty ? "有未保存的修改，先保存或放弃" : undefined} onClick={() => { void reload(); void loadRelease(); }}>
                <IconRefresh />刷新
              </button>
            }
          >
            {!settings ? (
              <EmptyState loading />
            ) : (
              <>
                <SettingsRow label="认证模式">
                  <span className="srow-val">{MODEL_ENGINES.map((engine) => `${MODEL_ENGINE_LABELS[engine]} ${enumLabel(modes[engine])}`).join(" · ")}</span>
                </SettingsRow>
                <SettingsRow label="引擎运行状态" desc="Claude Code / Codex 引擎能否正常出模型">
                  <StatusDot tone={engineReady ? "ok" : engineStatus ? "warn" : "off"}>{engineReady ? "就绪" : enumLabel(engineStatus)}</StatusDot>
                </SettingsRow>
                {MODEL_ENGINES.map((engine) => (
                  <SettingsRow key={`oneshot-${engine}`} label={`${MODEL_ENGINE_LABELS[engine]} 辅助模型`}>
                    <span className="srow-val">{settings.oneshot?.[engine] || "自动（目录里最轻量的）"}</span>
                  </SettingsRow>
                ))}
                {MODEL_ENGINES.map((engine) => (
                  <SettingsRow key={`catalog-${engine}`} label={`${MODEL_ENGINE_LABELS[engine]} 目录`} desc={<Link className="link" to="/models">到模型目录查看 / 刷新</Link>}>
                    <span className="srow-val">{catalogRow(engine)}</span>
                  </SettingsRow>
                ))}
                <SettingsRow label="网关"><span className="srow-val mono">{saved.gatewayUrl || "-"}</span></SettingsRow>
                <SettingsRow label="对外地址"><span className="srow-val mono">{saved.publicUrl || "-"}</span></SettingsRow>
                <SettingsRow label="GitLab">
                  <StatusDot tone={settings.gitlab?.configured ? "ok" : "off"}>{settings.gitlab?.configured ? "已就绪" : "未完整配置"}</StatusDot>
                </SettingsRow>
                {settings.engine?.error && <Note tone="err">{settings.engine.error}</Note>}
              </>
            )}
          </Sec>

          <Sec title="当前发版" actions={<Link className="btn secondary" to="/client-releases">管理发版</Link>}>
            {releaseError && <Note tone="warn">{releaseError}</Note>}
            {release ? (
              <>
                <SettingsRow label="当前版本"><span className="srow-val">{release.version}</span></SettingsRow>
                <SettingsRow label="发布日期"><span className="srow-val">{release.date || "-"}</span></SettingsRow>
                <SettingsRow label="状态"><span className="srow-val">{enumLabel(release.status)}</span></SettingsRow>
                <SettingsRow label="中文公告" desc={releaseTopics.map((topic) => topic.text).filter(Boolean).join("；") || "未填写"} />
              </>
            ) : (
              !releaseError && <EmptyState>当前没有已发布版本</EmptyState>
            )}
          </Sec>
        </>
      )}

      {section === "access" && (
        <Sec title="对外访问">
          <SettingsRow label="对外访问地址" desc="客户端登录时连接的地址，填错会导致无法登录。">
            <input className="sinput mono" aria-label="对外访问地址" value={form.publicUrl} onChange={(event) => setField("publicUrl", event.target.value)} placeholder="https://awb.example.com" />
          </SettingsRow>
          <SettingsRow label="模型网关" desc="两个引擎共用的上游地址（网关认证模式用）。">
            <input className="sinput mono" aria-label="网关 Base URL" value={form.gatewayUrl} onChange={(event) => setField("gatewayUrl", event.target.value)} placeholder="https://gateway.example.com" />
          </SettingsRow>
          <SettingsRow label="网关密钥" desc={secretDesc(settings?.gateway?.api_key_configured, settings?.gateway?.api_key_fingerprint)}>
            <SecretInput
              label="网关 API Key"
              value={form.gatewayKey}
              configured={Boolean(settings?.gateway?.api_key_configured)}
              clearing={form.clearGatewayKey}
              onChange={(value) => setField("gatewayKey", value)}
              onClear={() => setConfirmClearSecret("gateway")}
              onUndoClear={() => setField("clearGatewayKey", false)}
            />
          </SettingsRow>
        </Sec>
      )}

      {section === "auth" && (
        <Sec title="认证方式">
          <SettingsRow label="Claude 引擎认证" desc="网关模式走「对外访问」里的模型网关；订阅模式使用节点上登录的账号，订阅凭证在节点详情里同步。">
            <select aria-label="Claude 认证方式" value={form.authMode} onChange={(event) => setField("authMode", event.target.value)} disabled={busy}>
              {authModes.map((mode) => <option key={mode} value={mode}>{AUTH_LABELS[mode] || mode}</option>)}
            </select>
          </SettingsRow>
          <SettingsRow label="Codex 引擎认证" desc="与 Claude 各自独立：Claude 走订阅、Codex 走网关可以同时成立。">
            <select aria-label="Codex 认证方式" value={form.codexAuthMode} onChange={(event) => setField("codexAuthMode", event.target.value)} disabled={busy}>
              {authModes.map((mode) => <option key={mode} value={mode}>{AUTH_LABELS[mode] || mode}</option>)}
            </select>
          </SettingsRow>
          {MODEL_ENGINES.some(authChanged) ? (
            <Note tone="warn">
              保存后 {MODEL_ENGINES.filter(authChanged).map((engine) => MODEL_ENGINE_LABELS[engine]).join("、")} 的模型目录会标为「需要刷新」，到 <Link className="link" to="/models">模型目录</Link> 刷新一次。
            </Note>
          ) : (
            <Note>改认证方式后，对应引擎的模型目录要到「模型目录」刷新一次。</Note>
          )}
        </Sec>
      )}

      {section === "gitlab" && (
        <Sec title="GitLab 反馈">
          <SettingsRow label="GitLab 地址" desc="用户在客户端提交的问题反馈会创建为这个 GitLab 项目里的 issue。">
            <input className="sinput mono" aria-label="GitLab 地址" value={form.gitlabUrl} onChange={(event) => setField("gitlabUrl", event.target.value)} placeholder="https://git.example.com" />
          </SettingsRow>
          <SettingsRow label="项目路径">
            <input className="sinput mono" aria-label="项目路径" value={form.gitlabProject} onChange={(event) => setField("gitlabProject", event.target.value)} placeholder="group/repo" />
          </SettingsRow>
          <SettingsRow label="Project Access Token" desc={secretDesc(settings?.gitlab?.token_configured, settings?.gitlab?.token_fingerprint)}>
            <SecretInput
              label="Project Access Token"
              value={form.gitlabToken}
              configured={Boolean(settings?.gitlab?.token_configured)}
              clearing={form.clearGitlabToken}
              onChange={(value) => setField("gitlabToken", value)}
              onClear={() => setConfirmClearSecret("gitlab")}
              onUndoClear={() => setField("clearGitlabToken", false)}
            />
          </SettingsRow>
        </Sec>
      )}

      {section === "session" && (
        <Sec title="会话与工作区">
          <SettingsRow label="会话空闲回收" desc="闲置多久后回收（分钟）。Claude 与 Codex 会话共用；正在跑一轮的会话不会被回收，被回收的会话下次发消息时自动接上。">
            <input type="number" min="1" max="1440" aria-label="会话闲置多久后回收（分钟）" value={form.sessionIdleMinutes} onChange={(event) => setField("sessionIdleMinutes", event.target.value)} />
          </SettingsRow>
          <SettingsRow label="上传上限" desc="单个文件，单位 MB。">
            <input type="number" min="1" max="10240" aria-label="上传上限（MB）" value={form.uploadMaxMb} onChange={(event) => setField("uploadMaxMb", event.target.value)} />
          </SettingsRow>
          <SettingsRow label="SSH 上传" desc="允许上传到 SSH 项目。">
            <Switch label="允许上传到 SSH 项目" checked={form.uploadSshEnabled} onChange={(value) => setField("uploadSshEnabled", value)} />
          </SettingsRow>
          <SettingsRow label="个人工作区配额" desc="超出后不能再上传文件，已有内容不受影响。">
            <Switch label="启用个人工作区配额" checked={form.workspaceQuotaEnabled} onChange={(value) => setField("workspaceQuotaEnabled", value)} />
          </SettingsRow>
          <SettingsRow label="默认配额" desc="单位 MB，0 表示不限。">
            <input type="number" min="0" max="1048576" aria-label="默认配额（MB，0 为不限）" value={form.workspaceQuotaMb} onChange={(event) => setField("workspaceQuotaMb", event.target.value)} />
          </SettingsRow>
        </Sec>
      )}

      {dirty && (
        <div className="mp-dirtybar" role="region" aria-label="未保存的修改">
          <span>有未保存的修改{ITEMS.filter((item) => item.id !== "overview" && dirtyMap[item.id]).length > 0 && <> · {ITEMS.filter((item) => item.id !== "overview" && dirtyMap[item.id]).map((item) => item.label).join("、")}</>}</span>
          <button type="button" className="secondary" disabled={busy} onClick={discard}>放弃</button>
          <button type="button" disabled={busy} onClick={() => void save()}>{busy ? "保存中..." : "保存"}</button>
        </div>
      )}

      <ConfirmDialog
        open={confirmClearSecret !== null}
        title={confirmClearSecret === "gateway" ? "清除网关 API Key？" : "清除 GitLab Token？"}
        body={<p className="muted">清除后依赖该凭据的全局能力会不可用。点底部「保存」后生效，保存前可以撤销。</p>}
        confirmLabel="确认清除"
        danger
        onConfirm={() => {
          if (confirmClearSecret === "gateway") setField("clearGatewayKey", true);
          if (confirmClearSecret === "gitlab") setField("clearGitlabToken", true);
          setConfirmClearSecret(null);
        }}
        onCancel={() => setConfirmClearSecret(null)}
      />
      <ConfirmDialog
        open={guard.pending}
        title="放弃未保存的修改？"
        body={<p className="muted">平台设置里有改动还没保存，离开后会丢失。</p>}
        confirmLabel="放弃并离开"
        cancelLabel="留在这里"
        danger
        onConfirm={guard.leave}
        onCancel={guard.stay}
      />
    </SetLayout>
  );
}
