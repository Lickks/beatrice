// 平台设置（spec-B 第 9 节，/settings?section=overview|access|auth|gitlab|session）。
// 唯一主角：引擎能不能出模型、对外怎么连。唯一主动作：保存未保存的改动（底部条）。
import { useEffect, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  getGlobalControlSettings,
  getNodePlatformSettings,
  listClientReleases,
  listNodes,
  updateGlobalControlSettings,
  type ClientRelease,
  type ControlSettings,
  type ControlSettingsPatch,
  type ModelEngine,
} from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import { enumLabel } from "../../labels";
import { fmtTime } from "../../format";
import { ConfirmDialog, ErrorBar, PageHeader, StatusMark, Switch, useToast } from "../../ui";
import { useLeaveGuard } from "../../ui/hooks";
import { catalogCount, catalogMismatch, catalogOf, isSubscriptionMode, useLoad } from "../models/shared";
import "../models/pages.css";
import "./settings.css";

const SECTIONS = [
  { key: "overview", label: "概况" },
  { key: "access", label: "对外访问" },
  { key: "auth", label: "认证方式" },
  { key: "gitlab", label: "GitLab 反馈" },
  { key: "session", label: "会话与工作区" },
] as const;
type SectionKey = (typeof SECTIONS)[number]["key"];

const MB = 1024 * 1024;

/** 引擎状态（contract）：ready 为正常，其余都是认证异常。 */
const ENGINE_STATUS_TEXT: Record<string, string> = {
  ready: "就绪",
  missing_credentials: "缺少凭证",
  missing_gateway_base: "未配置网关地址",
  missing_gateway_key: "未配置网关密钥",
  host_store_readonly: "凭证目录只读",
  subscription_status_failed: "订阅状态读取失败",
};
const ENGINE_NAME: Record<ModelEngine, string> = { claude: "Claude", codex: "Codex" };

/** 表单草稿。密钥输入只在有新值时才算改动。 */
type Draft = {
  publicUrl: string;
  gatewayUrl: string;
  keyInput: string;
  keyClear: boolean;
  claudeAuth: string;
  codexAuth: string;
  gitlabUrl: string;
  gitlabPath: string;
  gitlabTokenInput: string;
  gitlabTokenClear: boolean;
  idleMin: string;
  uploadMb: string;
  uploadSsh: boolean;
  wsEnabled: boolean;
  wsMb: string;
};

function toDraft(s: ControlSettings): Draft {
  const mb = (bytes: number | undefined) => (bytes == null ? "" : String(+(bytes / MB).toFixed(2)));
  return {
    publicUrl: s.public_base_url ?? "",
    gatewayUrl: s.gateway?.base_url ?? "",
    keyInput: "",
    keyClear: false,
    claudeAuth: s.auth?.engines?.claude ?? s.auth?.mode ?? "gateway",
    codexAuth: s.auth?.engines?.codex ?? "gateway",
    gitlabUrl: s.gitlab?.base_url ?? "",
    gitlabPath: s.gitlab?.project_path ?? "",
    gitlabTokenInput: "",
    gitlabTokenClear: false,
    idleMin: s.session_policy?.idle_ms != null ? String(+(s.session_policy.idle_ms / 60_000).toFixed(2)) : "",
    uploadMb: mb(s.upload?.max_bytes),
    uploadSsh: !!s.upload?.ssh_enabled,
    wsEnabled: !!s.workspace?.quota_enabled,
    wsMb: mb(s.workspace?.quota_bytes ?? 0),
  };
}

/** 有改动的分区（overview 只读，不参与）。 */
function dirtyOf(d: Draft, b: Draft): Record<"access" | "auth" | "gitlab" | "session", boolean> {
  return {
    access: d.publicUrl !== b.publicUrl || d.gatewayUrl !== b.gatewayUrl || d.keyInput !== "" || d.keyClear !== b.keyClear,
    auth: d.claudeAuth !== b.claudeAuth || d.codexAuth !== b.codexAuth,
    gitlab:
      d.gitlabUrl !== b.gitlabUrl ||
      d.gitlabPath !== b.gitlabPath ||
      d.gitlabTokenInput !== "" ||
      d.gitlabTokenClear !== b.gitlabTokenClear,
    session:
      d.idleMin !== b.idleMin ||
      d.uploadMb !== b.uploadMb ||
      d.uploadSsh !== b.uploadSsh ||
      d.wsEnabled !== b.wsEnabled ||
      d.wsMb !== b.wsMb,
  };
}

const DIRTY_NAME: Record<"access" | "auth" | "gitlab" | "session", string> = {
  access: "对外访问",
  auth: "认证方式",
  gitlab: "GitLab 反馈",
  session: "会话与工作区",
};

function subscriptionLabel(mode: string): string {
  return isSubscriptionMode(mode) ? "订阅认证" : enumLabel(mode);
}

export function SettingsPage() {
  const { token } = useAuth();
  const tk = token ?? "";
  const notify = useToast();
  const [sp, setSp] = useSearchParams();
  const cfg = useLoad(() => getGlobalControlSettings(tk), [tk]);
  const releases = useLoad(() => listClientReleases(tk), [tk]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [authSaved, setAuthSaved] = useState(false);
  const [clearKeyOpen, setClearKeyOpen] = useState(false);
  const [clearTokenOpen, setClearTokenOpen] = useState(false);

  // 每次拿到服务端的值（首次、刷新、保存后）就以它为草稿起点。
  useEffect(() => {
    if (cfg.data) setDraft(toDraft(cfg.data));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg.updatedAt]);

  const raw = sp.get("section");
  const section: SectionKey = SECTIONS.some((x) => x.key === raw) ? (raw as SectionKey) : "overview";
  const setSection = (key: SectionKey) => {
    const next = new URLSearchParams(sp);
    next.set("section", key);
    setSp(next, { replace: true });
  };

  const base = cfg.data ? toDraft(cfg.data) : null;
  const dirty = base && draft ? dirtyOf(draft, base) : null;
  const dirtyList = dirty ? (Object.keys(dirty) as Array<keyof typeof DIRTY_NAME>).filter((k) => dirty[k]) : [];
  const anyDirty = dirtyList.length > 0;

  // 离开确认：外壳的 useLeaveGuard 拦站内跳转并处理刷新 / 关闭标签页。
  const { dialog: leaveDialog } = useLeaveGuard(anyDirty, { allowParams: ["section"] });

  const update = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));

  const discard = () => {
    if (cfg.data) setDraft(toDraft(cfg.data));
    setSaveErr(null);
  };

  const save = async () => {
    if (!draft || !base || !dirty || saving) return;
    setSaveErr(null);
    const patch: ControlSettingsPatch = {};
    if (dirty.session) {
      const idle = Number(draft.idleMin);
      if (!(idle > 0)) return setSaveErr("会话闲置回收时长必须大于 0");
      const up = Number(draft.uploadMb);
      if (!(up > 0)) return setSaveErr("上传上限必须大于 0");
      const ws = draft.wsMb.trim() === "" ? NaN : Number(draft.wsMb);
      if (!(ws >= 0 && ws <= 1_048_576)) return setSaveErr("默认配额请输入 0 到 1048576 之间的数字（MB），0 表示不限");
    }
    if (dirty.access) {
      patch.public_base_url = draft.publicUrl.trim();
      patch.gateway_base_url = draft.gatewayUrl.trim();
      if (draft.keyInput.trim()) patch.gateway_api_key = draft.keyInput.trim();
      if (draft.keyClear) patch.clear_gateway_api_key = true;
    }
    if (dirty.auth) {
      // 两个引擎的认证模式一起提交（即使只改了一个）。
      patch.auth_mode = draft.claudeAuth;
      patch.codex_auth_mode = draft.codexAuth;
    }
    if (dirty.gitlab) {
      patch.gitlab_base_url = draft.gitlabUrl.trim();
      patch.gitlab_project_path = draft.gitlabPath.trim();
      if (draft.gitlabTokenInput.trim()) patch.gitlab_token = draft.gitlabTokenInput.trim();
      if (draft.gitlabTokenClear) patch.clear_gitlab_token = true;
    }
    if (dirty.session) {
      patch.sessions_idle_ms = Math.round(Number(draft.idleMin) * 60_000);
      patch.upload_max_bytes = Math.round(Number(draft.uploadMb) * MB);
      patch.upload_ssh_enabled = draft.uploadSsh;
      patch.workspace_quota_enabled = draft.wsEnabled;
      patch.workspace_quota_bytes = draft.wsMb.trim() === "" ? 0 : Math.round(Number(draft.wsMb) * MB);
    }
    setSaving(true);
    try {
      const res = await updateGlobalControlSettings(tk, patch);
      cfg.setData(res);
      setDraft(toDraft(res));
      setAuthSaved(dirty.auth);
      if (res.probe && res.probe.ok === false) {
        notify({ text: `已保存，但网关探测失败：${res.probe.error ?? ""}`, tone: "error" });
      } else {
        notify({ text: "设置已保存" });
      }
    } catch (err) {
      setSaveErr(`全局设置保存失败：admin_platform_settings_set · ${friendlyError(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const dirtyEngines = base && draft ? (["claude", "codex"] as ModelEngine[]).filter((e) => (e === "claude" ? draft.claudeAuth !== base.claudeAuth : draft.codexAuth !== base.codexAuth)) : [];
  const s = cfg.data;
  const err = cfg.error ? new Error(`全局设置读取失败：admin_platform_settings_get · ${friendlyError(cfg.error)}`) : null;

  return (
    <div className="settings-page">
      <PageHeader title="平台设置" />
      {err && <ErrorBar error={err} onRetry={cfg.reload} />}
      {!s && !err && <p className="pf-note">加载中…</p>}

      {s && draft && base && (
        <div className="settings-layout">
          <nav className="settings-nav" aria-label="设置分区">
            {SECTIONS.map((x) => {
              const isDirty = x.key !== "overview" && dirty ? dirty[x.key as keyof typeof DIRTY_NAME] : false;
              return (
                <button
                  key={x.key}
                  type="button"
                  className={`settings-nav-item${section === x.key ? " is-on" : ""}`}
                  aria-current={section === x.key ? "page" : undefined}
                  onClick={() => setSection(x.key)}
                >
                  {x.label}
                  {isDirty && <span className="settings-dirty" aria-label="有未保存的修改"> · 未保存</span>}
                </button>
              );
            })}
          </nav>

          <div className="settings-main">
            {section === "overview" && (
              <OverviewSection s={s} releases={releases} reload={cfg.reload} anyDirty={anyDirty} />
            )}
            {section === "access" && (
              <section className="pf-section" aria-label="对外访问">
                <h2>对外访问</h2>
                <div className="pf-form">
                  <label className="pf-field">
                    <span>对外访问地址</span>
                    <input className="input mono" placeholder="https://awb.example.com" value={draft.publicUrl} onChange={(e) => update({ publicUrl: e.target.value })} />
                    <span className="pf-note">客户端登录时连接的地址，填错会导致无法登录。</span>
                  </label>
                  <label className="pf-field">
                    <span>模型网关</span>
                    <input className="input mono" placeholder="https://gateway.example.com" value={draft.gatewayUrl} onChange={(e) => update({ gatewayUrl: e.target.value })} />
                    <span className="pf-note">两个引擎共用的上游地址（网关认证模式用）。</span>
                  </label>
                  <SecretField
                    label="网关密钥"
                    configured={!!s.gateway?.api_key_configured}
                    fingerprint={s.gateway?.api_key_fingerprint ?? null}
                    value={draft.keyInput}
                    cleared={draft.keyClear}
                    onChange={(v) => update({ keyInput: v, keyClear: false })}
                    onClearRequest={() => setClearKeyOpen(true)}
                    onUndoClear={() => update({ keyClear: false })}
                  />
                </div>
              </section>
            )}

            {section === "auth" && (
              <section className="pf-section" aria-label="认证方式">
                <h2>认证方式</h2>
                <div className="pf-form">
                  <label className="pf-field">
                    <span>Claude 引擎认证</span>
                    <select className="input" value={draft.claudeAuth} onChange={(e) => update({ claudeAuth: e.target.value })}>
                      <option value="gateway">网关认证</option>
                      <option value="claude_subscription">订阅认证</option>
                    </select>
                  </label>
                  <label className="pf-field">
                    <span>Codex 引擎认证</span>
                    <select className="input" value={draft.codexAuth} onChange={(e) => update({ codexAuth: e.target.value })}>
                      <option value="gateway">网关认证</option>
                      <option value="claude_subscription">订阅认证</option>
                    </select>
                  </label>
                </div>
                <p className="pf-note">
                  Claude「网关模式走「对外访问」里的模型网关；订阅模式使用节点上登录的账号，订阅凭证在节点详情里同步。」Codex「与 Claude 各自独立：Claude 走订阅、Codex 走网关可以同时成立。」
                </p>
                {dirtyEngines.length > 0 ? (
                  <p className="pf-note pf-warn">
                    保存后 {dirtyEngines.map((e) => ENGINE_NAME[e]).join("、")} 的模型目录会标为「需要刷新」，到 <Link to="/models">「模型目录」</Link>刷新一次。
                  </p>
                ) : (
                  <p className="pf-note">
                    改认证方式后，对应引擎的模型目录要到 <Link to="/models">「模型目录」</Link>刷新一次。
                  </p>
                )}
                {authSaved && !dirtyEngines.length && (
                  <p className="pf-note pf-warn">
                    设置已保存。认证方式变了，到 <Link to="/models">「模型目录」</Link>刷新对应引擎的目录
                  </p>
                )}
              </section>
            )}

            {section === "gitlab" && (
              <section className="pf-section" aria-label="GitLab 反馈">
                <h2>GitLab 反馈</h2>
                <p className="pf-note">用户在客户端提交的问题反馈会创建为这个 GitLab 项目里的 issue。</p>
                <div className="pf-form">
                  <label className="pf-field">
                    <span>GitLab 地址</span>
                    <input className="input mono" placeholder="https://git.example.com" value={draft.gitlabUrl} onChange={(e) => update({ gitlabUrl: e.target.value })} />
                  </label>
                  <label className="pf-field">
                    <span>项目路径</span>
                    <input className="input mono" placeholder="group/repo" value={draft.gitlabPath} onChange={(e) => update({ gitlabPath: e.target.value })} />
                  </label>
                  <SecretField
                    label="Project Access Token"
                    configured={!!s.gitlab?.token_configured}
                    fingerprint={s.gitlab?.token_fingerprint ?? null}
                    value={draft.gitlabTokenInput}
                    cleared={draft.gitlabTokenClear}
                    onChange={(v) => update({ gitlabTokenInput: v, gitlabTokenClear: false })}
                    onClearRequest={() => setClearTokenOpen(true)}
                    onUndoClear={() => update({ gitlabTokenClear: false })}
                  />
                </div>
              </section>
            )}

            {section === "session" && (
              <section className="pf-section" aria-label="会话与工作区">
                <h2>会话与工作区</h2>
                <div className="pf-form">
                  <label className="pf-field">
                    <span>会话空闲回收（分钟）</span>
                    <input className="input settings-num" type="number" min={1} max={1440} value={draft.idleMin} onChange={(e) => update({ idleMin: e.target.value })} />
                    <span className="pf-note">闲置多久后回收（分钟）。Claude 与 Codex 会话共用；正在跑一轮的会话不会被回收，被回收的会话下次发消息时自动接上。</span>
                  </label>
                  <label className="pf-field">
                    <span>上传上限（MB）</span>
                    <input className="input settings-num" type="number" min={1} max={10240} value={draft.uploadMb} onChange={(e) => update({ uploadMb: e.target.value })} />
                    <span className="pf-note">单个文件，单位 MB。</span>
                  </label>
                  <div className="pf-check">
                    <Switch label="允许上传到 SSH 项目" checked={draft.uploadSsh} onChange={(v) => update({ uploadSsh: v })} />
                    <span>允许上传到 SSH 项目</span>
                  </div>
                  <div className="pf-check">
                    <Switch label="启用个人工作区配额" checked={draft.wsEnabled} onChange={(v) => update({ wsEnabled: v })} />
                    <span>启用个人工作区配额</span>
                  </div>
                  <p className="pf-note">超出后不能再上传文件，已有内容不受影响。</p>
                  <label className="pf-field">
                    <span>默认配额（MB）</span>
                    <input className="input settings-num" type="number" min={0} max={1048576} value={draft.wsMb} onChange={(e) => update({ wsMb: e.target.value })} />
                    <span className="pf-note">单位 MB，0 表示不限。</span>
                  </label>
                </div>
              </section>
            )}

            {saveErr && <p className="step-error">■ {saveErr}</p>}
          </div>
        </div>
      )}

      {anyDirty && (
        <div className="settings-savebar" role="region" aria-label="未保存的修改">
          <span>
            有未保存的修改：{dirtyList.map((k) => DIRTY_NAME[k]).join("、")}
          </span>
          <button type="button" className="btn" onClick={discard} disabled={saving}>
            放弃
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving}>
            {saving ? "保存中..." : "保存"}
          </button>
        </div>
      )}

      <ConfirmDialog
        open={clearKeyOpen}
        title="清除网关 API Key？"
        body="清除后依赖该凭据的全局能力会不可用。点「保存」后生效，保存前可以撤销。"
        confirmLabel="确认清除"
        danger
        onConfirm={() => {
          update({ keyInput: "", keyClear: true });
          setClearKeyOpen(false);
        }}
        onCancel={() => setClearKeyOpen(false)}
      />
      <ConfirmDialog
        open={clearTokenOpen}
        title="清除 GitLab Token？"
        body="清除后依赖该凭据的全局能力会不可用。点「保存」后生效，保存前可以撤销。"
        confirmLabel="确认清除"
        danger
        onConfirm={() => {
          update({ gitlabTokenInput: "", gitlabTokenClear: true });
          setClearTokenOpen(false);
        }}
        onCancel={() => setClearTokenOpen(false)}
      />

      {leaveDialog}
    </div>
  );
}

function SecretField({
  label,
  configured,
  fingerprint,
  value,
  cleared,
  onChange,
  onClearRequest,
  onUndoClear,
}: {
  label: string;
  configured: boolean;
  fingerprint: string | null;
  value: string;
  cleared: boolean;
  onChange: (v: string) => void;
  onClearRequest: () => void;
  onUndoClear: () => void;
}) {
  const [show, setShow] = useState(false);
  const hint = configured ? `已配置 · 指纹 ${fingerprint ?? "—"}` : "未配置";
  let status: ReactNode;
  if (cleared) {
    status = (
      <span>
        保存后清除 <button type="button" className="link" onClick={onUndoClear}>撤销</button>
      </span>
    );
  } else {
    status = (
      <span className="pf-note">
        {hint}
        {configured && value === "" && (
          <>
            {" "}
            <button type="button" className="link" onClick={onClearRequest}>
              清除
            </button>
          </>
        )}
      </span>
    );
  }
  return (
    <div className="pf-field">
      <span>{label}</span>
      <div className="settings-secret">
        <input
          className="input mono"
          type={show ? "text" : "password"}
          placeholder={configured ? "填写新值以更换" : "未配置"}
          value={value}
          disabled={cleared}
          onChange={(e) => onChange(e.target.value)}
          aria-label={label}
        />
        <button type="button" className="btn" disabled={value === ""} onClick={() => setShow((x) => !x)}>
          {show ? "隐藏" : "显示"}
        </button>
      </div>
      {status}
    </div>
  );
}

type FleetEngine = { status: string | null; error: string | null };
type FleetNode = {
  id: string;
  name: string;
  /** 节点设置读取成功；失败时 engines 为空。 */
  readable: boolean;
  engines: Partial<Record<ModelEngine, FleetEngine>>;
};
type Fleet = { online: number; nodes: FleetNode[] };

/** 逐台在线节点读 engines.<引擎>.status（契约：节点设置里的引擎状态）。平台设置本身不返回引擎状态。 */
async function loadEngineFleet(tk: string): Promise<Fleet> {
  const all = await listNodes(tk);
  const online = all.filter((n) => n.status === "online");
  const settled = await Promise.allSettled(online.map((n) => getNodePlatformSettings(tk, n.id)));
  return {
    online: online.length,
    nodes: online.map((n, i) => {
      const r = settled[i];
      if (r.status === "rejected") return { id: n.id, name: n.name, readable: false, engines: {} };
      const raw = (r.value?.engines ?? {}) as Partial<Record<ModelEngine, { status?: string; error?: string }>>;
      const pick = (e: ModelEngine): FleetEngine | undefined =>
        raw[e] ? { status: raw[e]?.status ?? null, error: raw[e]?.error ?? null } : undefined;
      return { id: n.id, name: n.name, readable: true, engines: { claude: pick("claude"), codex: pick("codex") } };
    }),
  };
}

function isEngineReady(n: FleetNode, e: ModelEngine): boolean {
  return n.readable && n.engines[e]?.status === "ready";
}

function issueTitle(n: FleetNode, e: ModelEngine): string {
  if (!n.readable) return `${n.name}：读取失败`;
  const st = n.engines[e];
  return `${n.name}：${st?.status ? (ENGINE_STATUS_TEXT[st.status] ?? enumLabel(st.status)) : "未知"}`;
}

function EngineFleetLine({ engine, fleet }: { engine: ModelEngine; fleet: Fleet }) {
  const M = fleet.online;
  const ready = fleet.nodes.filter((n) => isEngineReady(n, engine)).length;
  const issues = fleet.nodes.filter((n) => !isEngineReady(n, engine));
  const tone = ready === M ? "ok" : ready === 0 ? "bad" : "warn";
  const text = ready === M ? `就绪 ${ready}/${M} 台节点` : ready === 0 ? `未就绪 0/${M} 台节点` : `部分就绪 ${ready}/${M} 台节点`;
  return (
    <div className="settings-fleet-engine">
      <div>
        <span>{ENGINE_NAME[engine]}</span> <StatusMark tone={tone}>{text}</StatusMark>
      </div>
      {issues.length > 0 && (
        <ul className="settings-fleet-issues">
          {issues.map((n) => {
            const detail = n.readable ? n.engines[engine]?.error : null;
            return (
              <li key={n.id} className="settings-fleet-issue">
                <div className="settings-fleet-issue-head">
                  <span>{issueTitle(n, engine)}</span>
                  <Link to={`/nodes/${n.id}`}>去节点详情 →</Link>
                </div>
                {detail && <div className="settings-fleet-issue-detail">{detail}</div>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function OverviewSection({
  s,
  releases,
  reload,
  anyDirty,
}: {
  s: ControlSettings;
  releases: { data: { current_version?: string; items?: ClientRelease[] } | undefined; error: unknown; loading: boolean };
  reload: () => void;
  anyDirty: boolean;
}) {
  const { token } = useAuth();
  const fleet = useLoad(() => loadEngineFleet(token ?? ""), [token]);
  const engines: ModelEngine[] = ["claude", "codex"];
  const current = releases.data?.items?.find((r) => r.version === releases.data?.current_version);
  const zh = current?.contentByLocale?.["zh-CN"] ?? current?.content_by_locale?.["zh-CN"];
  const notes = (zh?.topics ?? [])
    .map((t) => t.text)
    .filter((t): t is string => !!t)
    .join("；");

  return (
    <>
      <section className="pf-section" aria-label="引擎">
        <div className="pf-section-head">
          <h2>引擎</h2>
          <span>
            <Link to="/models">模型目录</Link>{" "}
            <button
              type="button"
              className="btn"
              onClick={() => {
                reload();
                fleet.reload();
              }}
              disabled={anyDirty}
              title={anyDirty ? "有未保存的修改，先保存或放弃" : undefined}
            >
              刷新
            </button>
          </span>
        </div>
        <p className="pf-note">引擎运行状态（逐台在线节点读取）。Claude Code / Codex 引擎能否正常出模型。</p>
        {fleet.error ? (
          <p className="pf-note pf-warn">节点列表读取失败：admin_node_list · {friendlyError(fleet.error)}</p>
        ) : !fleet.data ? (
          <p className="pf-note">加载中…</p>
        ) : fleet.data.online === 0 ? (
          <p className="pf-note">没有在线节点</p>
        ) : (
          engines.map((e) => <EngineFleetLine key={e} engine={e} fleet={fleet.data!} />)
        )}
        <dl className="pf-kv">
          {engines.map((e) => {
            const mode = s.auth?.engines?.[e] ?? "";
            const { catalog, meta } = catalogOf(s, e);
            const count = catalogCount(catalog);
            const mismatch = catalogMismatch(catalog, meta, mode);
            let catalogText: string;
            let warn = false;
            if (mismatch) {
              catalogText = "需要刷新 · 目录与当前认证模式不一致";
              warn = true;
            } else if (meta?.loading || meta?.pending) {
              catalogText = "正在后台获取";
            } else if (count === 0) {
              catalogText = "需要刷新 · 还没有目录";
              warn = true;
            } else {
              catalogText = `${enumLabel(catalog?.source)} · ${count} 个 · ${fmtTime(meta?.fetched_at)}`;
              warn = !!meta?.stale || !!meta?.last_error;
            }
            return (
              <div key={e} className="settings-engine-row">
                <dt>{ENGINE_NAME[e]}</dt>
                <dd>
                  <div>认证模式：{mode ? subscriptionLabel(mode) : "未设置"}</div>
                  <div>辅助模型：{s.oneshot?.[e] ?? "自动（目录里最轻量的）"}</div>
                  <div className={warn ? "pf-warn" : undefined}>目录状态：{catalogText}</div>
                </dd>
              </div>
            );
          })}
        </dl>
      </section>

      <section className="pf-section" aria-label="连接">
        <h2>连接</h2>
        <dl className="pf-kv">
          <dt>模型网关</dt>
          <dd className="mono">{s.gateway?.base_url || "-"}</dd>
          <dt>对外地址</dt>
          <dd className="mono">{s.public_base_url || "-"}</dd>
          <dt>GitLab 反馈</dt>
          <dd>{s.gitlab?.configured ? "已就绪" : "未完整配置"}</dd>
        </dl>
      </section>

      <section className="pf-section" aria-label="当前发版">
        <div className="pf-section-head">
          <h2>当前发版</h2>
          <Link to="/client-releases">管理发版</Link>
        </div>
        {releases.error ? (
          <p className="pf-note pf-warn">
            发版信息读取失败：admin_client_release_list · {friendlyError(releases.error)}
          </p>
        ) : releases.loading && !releases.data ? (
          <p className="pf-note">加载中…</p>
        ) : !current ? (
          <p className="pf-note">当前没有已发布版本</p>
        ) : (
          <dl className="pf-kv">
            <dt>版本</dt>
            <dd className="mono">{current.version}</dd>
            <dt>发布日期</dt>
            <dd>{current.date || "—"}</dd>
            <dt>状态</dt>
            <dd>{enumLabel(current.status)}</dd>
            <dt>中文公告</dt>
            <dd>{notes || "未填写"}</dd>
          </dl>
        )}
      </section>
    </>
  );
}
