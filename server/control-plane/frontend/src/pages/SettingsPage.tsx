// 平台设置：概况 / 对外访问 / 认证方式 / GitLab 反馈 / 会话与工作区。
// 模型目录、分组、额度在 /models。客户端设置页同款布局，当前分区写在 ?section=。
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { listClientReleases, MODEL_ENGINE_LABELS, MODEL_ENGINES, type ClientRelease, type ControlSettings, type ControlSettingsPatch } from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import { EmptyState, ErrorBar, SettingsRow, StatusDot, Switch } from "../components/ui";
import { IconRefresh } from "../icons";
import {
  AUTH_LABELS,
  Note,
  Sec,
  SaveFoot,
  SetLayout,
  catalogMatchesAuthMode,
  engineCatalog,
  engineCatalogModels,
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
  sessionIdleMinutes: string;
  uploadMaxMb: string;
  uploadSshEnabled: boolean;
  workspaceQuotaEnabled: boolean;
  workspaceQuotaMb: string;
  gitlabUrl: string;
  gitlabProject: string;
  gitlabToken: string;
};

function toForm(settings: ControlSettings | null): FormState {
  const modes = savedAuthModes(settings);
  return {
    publicUrl: settings?.public_base_url || "",
    authMode: modes.claude,
    codexAuthMode: modes.codex,
    gatewayUrl: settings?.gateway?.base_url || "",
    gatewayKey: settings?.gateway?.api_key || "",
    sessionIdleMinutes: String(Math.round((settings?.session_policy?.idle_ms ?? 1_800_000) / 60_000)),
    uploadMaxMb: String(Math.round((settings?.upload?.max_bytes ?? 500 * 1024 * 1024) / 1024 / 1024)),
    uploadSshEnabled: settings?.upload?.ssh_enabled === true,
    workspaceQuotaEnabled: settings?.workspace?.quota_enabled === true,
    workspaceQuotaMb: String(Math.round((settings?.workspace?.quota_bytes ?? 5 * 1024 * 1024 * 1024) / 1024 / 1024)),
    gitlabUrl: settings?.gitlab?.base_url || "",
    gitlabProject: settings?.gitlab?.project_path || "",
    gitlabToken: settings?.gitlab?.token || "",
  };
}

function positiveNumber(value: string, label: string): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${label}必须大于 0`);
  return number;
}

/** 密钥输入：不回显原文，已配置时只显示「已配置 · 指纹」；留空保存不覆盖。 */
function SecretInput({
  value,
  configured,
  onChange,
  onClear,
  label,
}: {
  value: string;
  configured: boolean;
  onChange: (v: string) => void;
  onClear: () => void;
  label: string;
}) {
  const [show, setShow] = useState(false);
  return (
    <div className="srow-secret">
      <input type={show ? "text" : "password"} autoComplete="off" aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} placeholder={configured ? "填写新值以更换" : "未配置"} />
      <button type="button" className="secondary" disabled={!value} onClick={() => setShow((v) => !v)}>{show ? "隐藏" : "显示"}</button>
      {configured && <button type="button" className="danger" onClick={onClear}>清除</button>}
    </div>
  );
}

const secretDesc = (configured?: boolean, fingerprint?: string | null) => (configured ? `已配置 · 指纹 ${fingerprint || "-"}` : "未配置");

export default function SettingsPage() {
  const { token } = useAuth();
  const [section, setSection] = useSection(ITEMS.map((item) => item.id), "overview" as SectionId);
  const { settings, setSettings, loadError, loading, reload } = useControlSettings(token);
  const [form, setForm] = useState<FormState>(() => toForm(null));
  const [gatewayKeyDirty, setGatewayKeyDirty] = useState(false);
  const [gitlabTokenDirty, setGitlabTokenDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmClearSecret, setConfirmClearSecret] = useState<"gateway" | "gitlab" | null>(null);
  const [release, setRelease] = useState<ClientRelease | null>(null);
  const [releaseError, setReleaseError] = useState("");

  // 设置重新读到 / 保存成功后，表单回到服务端的值。
  useEffect(() => {
    setForm(toForm(settings));
    setGatewayKeyDirty(false);
    setGitlabTokenDirty(false);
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

  const saved = toForm(settings);
  const setField = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((current) => ({ ...current, [key]: value }));

  const save = async (patch: ControlSettingsPatch, success: string) => {
    if (!token) return;
    setBusy(true);
    const result = await saveSettings(token, patch, success);
    if (result) setSettings(result);
    setBusy(false);
  };

  // 只提交改动过的字段：改对外地址不会连带让网关目录 / 档位探测失效。
  const gatewayKeyChanged = gatewayKeyDirty && form.gatewayKey.trim() !== "";
  const accessDirty = form.publicUrl !== saved.publicUrl || form.gatewayUrl !== saved.gatewayUrl || gatewayKeyChanged;
  const saveAccess = () => {
    const patch: ControlSettingsPatch = {};
    if (form.publicUrl !== saved.publicUrl) patch.public_base_url = form.publicUrl.trim();
    if (form.gatewayUrl !== saved.gatewayUrl) patch.gateway_base_url = form.gatewayUrl.trim();
    if (gatewayKeyChanged) patch.gateway_api_key = form.gatewayKey.trim();
    void save(patch, "对外访问设置已保存");
  };

  const authDirty = form.authMode !== saved.authMode || form.codexAuthMode !== saved.codexAuthMode;
  const saveAuth = () => void save({ auth_mode: form.authMode, codex_auth_mode: form.codexAuthMode }, "认证方式已保存");

  const gitlabTokenChanged = gitlabTokenDirty && form.gitlabToken.trim() !== "";
  const gitlabDirty = form.gitlabUrl !== saved.gitlabUrl || form.gitlabProject !== saved.gitlabProject || gitlabTokenChanged;
  const saveGitlab = () => {
    const patch: ControlSettingsPatch = { gitlab_base_url: form.gitlabUrl.trim(), gitlab_project_path: form.gitlabProject.trim() };
    if (gitlabTokenChanged) patch.gitlab_token = form.gitlabToken.trim();
    void save(patch, "GitLab 设置已保存");
  };

  const sessionKeys = ["sessionIdleMinutes", "uploadMaxMb", "uploadSshEnabled", "workspaceQuotaEnabled", "workspaceQuotaMb"] as const;
  const sessionDirty = sessionKeys.some((key) => form[key] !== saved[key]);
  const saveSession = () => {
    try {
      void save(
        {
          sessions_idle_ms: Math.round(positiveNumber(form.sessionIdleMinutes, "会话闲置回收时长") * 60_000),
          upload_max_bytes: Math.round(positiveNumber(form.uploadMaxMb, "上传上限") * 1024 * 1024),
          upload_ssh_enabled: form.uploadSshEnabled,
          workspace_quota_enabled: form.workspaceQuotaEnabled,
          workspace_quota_bytes: Math.round(Number(form.workspaceQuotaMb) * 1024 * 1024),
        },
        "会话与工作区设置已保存",
      );
    } catch (validationError) {
      notifyErr(errorMessage(validationError));
    }
  };

  const clearSecret = async () => {
    const target = confirmClearSecret;
    setConfirmClearSecret(null);
    if (!target) return;
    await save(target === "gateway" ? { clear_gateway_api_key: true } : { clear_gitlab_token: true }, target === "gateway" ? "网关 API Key 已清除" : "GitLab Token 已清除");
  };

  const modes = savedAuthModes(settings);
  const authModes = settings?.auth?.modes?.length ? settings.auth.modes : ["gateway", "claude_subscription"];
  const catalogLine = (engine: "claude" | "codex") => {
    const catalog = engineCatalog(settings, engine);
    if ((catalog?.models?.length || catalog?.model_ids?.length) && !catalogMatchesAuthMode(catalog, modes[engine])) return "与当前认证模式不一致";
    if (!catalog?.source) return "还没探过";
    return `${catalog.source} · ${engineCatalogModels(settings, modes[engine], engine).length} 个`;
  };
  const releaseTopics = release ? (release.contentByLocale || release.content_by_locale)?.["zh-CN"]?.topics || [] : [];
  const engineReady = Boolean(settings?.engine?.ready);

  return (
    <SetLayout title="平台设置" items={[...ITEMS]} section={section} onSection={setSection}>
      {loadError && <ErrorBar onRetry={() => void reload()}>{loadError}</ErrorBar>}

      {section === "overview" && (
        <>
          <Sec
            title="当前状态"
            actions={
              <button type="button" className="secondary" disabled={loading} onClick={() => { void reload(); void loadRelease(); }}>
                <IconRefresh />刷新
              </button>
            }
          >
            {!settings ? (
              <EmptyState loading />
            ) : (
              <>
                <SettingsRow label="认证模式">
                  <span className="srow-val">{MODEL_ENGINES.map((engine) => `${MODEL_ENGINE_LABELS[engine]} ${modes[engine]}`).join(" · ")}</span>
                </SettingsRow>
                <SettingsRow label="运行状态">
                  <StatusDot tone={engineReady ? "ok" : "warn"}>{engineReady ? "ready" : settings.engine?.status || "-"}</StatusDot>
                </SettingsRow>
                {MODEL_ENGINES.map((engine) => (
                  <SettingsRow key={`oneshot-${engine}`} label={`${MODEL_ENGINE_LABELS[engine]} 辅助模型`}>
                    <span className="srow-val">{settings.oneshot?.[engine] || "自动（目录里最轻量的）"}</span>
                  </SettingsRow>
                ))}
                {MODEL_ENGINES.map((engine) => (
                  <SettingsRow key={`catalog-${engine}`} label={`${MODEL_ENGINE_LABELS[engine]} 目录`}>
                    <span className="srow-val">{catalogLine(engine)}</span>
                  </SettingsRow>
                ))}
                <SettingsRow label="网关"><span className="srow-val mono">{form.gatewayUrl || "-"}</span></SettingsRow>
                <SettingsRow label="对外地址"><span className="srow-val mono">{form.publicUrl || "-"}</span></SettingsRow>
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
                <SettingsRow label="状态"><span className="srow-val">{release.status || "-"}</span></SettingsRow>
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
              onChange={(value) => { setField("gatewayKey", value); setGatewayKeyDirty(true); }}
              onClear={() => setConfirmClearSecret("gateway")}
            />
          </SettingsRow>
          <SaveFoot dirty={accessDirty} busy={busy} label="保存对外访问设置" onSave={saveAccess} />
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
          <SaveFoot dirty={authDirty} busy={busy} label="保存认证设置" onSave={saveAuth} />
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
              onChange={(value) => { setField("gitlabToken", value); setGitlabTokenDirty(true); }}
              onClear={() => setConfirmClearSecret("gitlab")}
            />
          </SettingsRow>
          <SaveFoot dirty={gitlabDirty} busy={busy} label="保存 GitLab" onSave={saveGitlab} />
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
          <SaveFoot dirty={sessionDirty} busy={busy} label="保存会话与工作区设置" onSave={saveSession} />
        </Sec>
      )}

      <ConfirmDialog
        open={confirmClearSecret !== null}
        title={confirmClearSecret === "gateway" ? "清除网关 API Key？" : "清除 GitLab Token？"}
        body={<p className="muted">清除后依赖该凭据的全局能力会立即不可用。</p>}
        confirmLabel="确认清除"
        danger
        busy={busy}
        onConfirm={() => void clearSecret()}
        onCancel={() => setConfirmClearSecret(null)}
      />
    </SetLayout>
  );
}
