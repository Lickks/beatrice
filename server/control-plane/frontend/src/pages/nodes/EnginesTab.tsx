import { ReactNode, useCallback, useEffect, useState } from "react";
import {
  clearNodeClaudeAuth, clearNodeCodexAuth, getNodeClaudeUsage, getNodeCodexUsage, getNodePlatformSettings, refreshNodeModelCatalog,
  syncNodeClaudeAuth, syncNodeCodexAuth, testNodeModelConnection, verifyNodeClaudeAuth, verifyNodeCodexAuth,
  type AdminData, type CodexUsage,
} from "../../api";
import { useAuth } from "../../auth";
import ConfirmDialog from "../../components/ConfirmDialog";
import { number, obj, pick, time } from "../../components/nodeResources";
import { Card, EmptyState, Meter, Segmented, SettingsRow, SettingsSection, StatusDot, toast, usePersistedState } from "../../components/ui";
import { IconRefresh } from "../../icons";
import { enumLabel } from "../../labels";
import { message, type Versions } from "./shared";
import { Note, Val } from "./widgets";

type EngineKey = "claude" | "codex";
const LABEL: Record<EngineKey, string> = { claude: "Claude Code", codex: "Codex" };
const USAGE_REASONS: Record<string, string> = {
  gateway: "节点当前是网关认证，没有订阅余量可看。",
  missing_credentials: "节点还没有同步 Claude 登录凭据。",
  unauthorized: "订阅凭据已失效，请重新同步节点 Claude 登录。",
  rate_limited: "上游用量端点限流，稍后再刷新。",
  empty: "上游没有返回可解析的用量窗口。",
};
const CODEX_USAGE_REASONS: Record<string, string> = {
  gateway_mode_no_subscription: "节点 Codex 当前是网关认证，没有订阅余量可看。",
  codex_usage_unavailable: "暂时读不到 Codex 订阅余量：节点还没同步 Codex 登录，或上游读取失败，稍后再刷新。",
};
/** 两个引擎的订阅凭据操作。Codex 验证结果 ok=false 时不抛错，这里转成报错。 */
const CREDENTIALS = {
  claude: { dir: "~/.claude", sync: syncNodeClaudeAuth, verify: verifyNodeClaudeAuth, clear: clearNodeClaudeAuth },
  codex: {
    dir: "~/.codex", sync: syncNodeCodexAuth, clear: clearNodeCodexAuth,
    verify: async (token: string, nodeId: string) => {
      const result = await verifyNodeCodexAuth(token, nodeId);
      if (!result.verify?.ok) throw new Error(`Codex 凭据验证失败：${result.verify?.detail || "未知原因"}`);
      return result;
    },
  },
} as const;

const rowsOf = (root: AdminData, path: string): AdminData[] => { const value = pick(root, path); return Array.isArray(value) ? value.map(obj) : []; };
function codexCredits(credits: AdminData | null | undefined): string {
  const c = obj(credits);
  if (c.unlimited === true) return "不限";
  if (c.has_credits === false) return "无";
  return c.balance != null ? String(c.balance) : "不可用";
}
/** 一条用量窗口：已用百分比 + 重置时间（epoch 秒）。窗口数据缺失时不渲染。 */
function QuotaRow({ label, window: win, usedKey = "utilization", resetKey = "resetsAt" }: { label: string; window: AdminData | null | undefined; usedKey?: string; resetKey?: string }) {
  const used = number(pick(obj(win), usedKey));
  if (used === null) return null;
  const resets = number(pick(obj(win), resetKey));
  return <SettingsRow label={label} desc={resets ? `重置于 ${time(resets * 1000)}` : undefined}><span className="nd-meter"><Meter value={used} label={`${used.toFixed(used >= 10 ? 0 : 1)}%`} /></span></SettingsRow>;
}

export default function EnginesTab({
  nodeId, installed, latest, reloadKey, onUpgrade,
}: {
  nodeId: string;
  installed: Versions[string] | undefined;
  latest: Record<string, string>;
  reloadKey: number;
  onUpgrade: (engine: EngineKey) => void;
}) {
  const { token } = useAuth();
  const [engine, setEngine] = usePersistedState<EngineKey>("node-engine", "claude");
  const [settings, setSettings] = useState<AdminData>({});
  const [settingsError, setSettingsError] = useState("");
  const [usage, setUsage] = useState<AdminData | null>(null);
  const [usageError, setUsageError] = useState("");
  const [usageLoading, setUsageLoading] = useState(false);
  const [codexUsage, setCodexUsage] = useState<CodexUsage | null>(null);
  const [codexUsageError, setCodexUsageError] = useState("");
  const [codexUsageLoading, setCodexUsageLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmClear, setConfirmClear] = useState<EngineKey | null>(null);

  const loadSettings = useCallback(async (refresh = false) => {
    if (!token) return;
    try { setSettings(await getNodePlatformSettings(token, nodeId, refresh)); setSettingsError(""); } catch (reason) { setSettingsError(`节点诊断数据不可用：${message(reason)}`); }
  }, [token, nodeId]);
  const loadUsage = useCallback(async (force = false) => {
    if (!token) return;
    setUsageLoading(true);
    try { setUsage(await getNodeClaudeUsage(token, nodeId, force)); setUsageError(""); } catch (reason) { setUsage(null); setUsageError(`订阅余量不可用：${message(reason)}`); } finally { setUsageLoading(false); }
  }, [token, nodeId]);
  const loadCodexUsage = useCallback(async () => {
    if (!token) return;
    setCodexUsageLoading(true);
    try { setCodexUsage(await getNodeCodexUsage(token, nodeId)); setCodexUsageError(""); } catch (reason) { setCodexUsage(null); setCodexUsageError(`订阅余量不可用：${message(reason)}`); } finally { setCodexUsageLoading(false); }
  }, [token, nodeId]);
  useEffect(() => { void loadSettings(); void loadUsage(); void loadCodexUsage(); }, [loadSettings, loadUsage, loadCodexUsage, reloadKey]);

  const action = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true); setError("");
    try { await fn(); toast(ok); await loadSettings(true); } catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  };

  const engines = obj(pick(settings, "engines") || {});
  const stateOf = (key: EngineKey) => obj(pick(engines, key) || (key === "claude" ? pick(settings, "engine") : undefined) || {});
  const catalogOf = (key: EngineKey) => {
    const bucket = obj(pick(settings, key === "codex" ? "codex_catalog" : "catalog") || {});
    return { source: pick(bucket, "source"), count: number(pick(bucket, "model_count")), error: pick(bucket, "error"), models: rowsOf(bucket, "models") };
  };
  const tone = (key: EngineKey) => (Object.keys(stateOf(key)).length === 0 ? "off" : pick(stateOf(key), "ready") ? "ok" : "bad") as "ok" | "bad" | "off";

  const state = stateOf(engine);
  const bucket = catalogOf(engine);
  const sub = obj(pick(state, "subscription"));
  const mode = pick(state, "mode");
  const cred = CREDENTIALS[engine];
  const label = LABEL[engine];
  const version = installed?.[engine] || "";
  const newest = latest[engine] || "";
  const stale = !!version && !!newest && version !== newest;
  const codexQuota = codexUsage?.available === true ? codexUsage : null;

  const usageBlock = (title: string, data: AdminData | null, err: string, loading: boolean, reasons: Record<string, string>, onRefresh: () => void, children: ReactNode) => {
    const available = pick(obj(data), "available") === true;
    return <SettingsSection title={title}>
      <SettingsRow label="5 小时 / 7 天窗口" desc="已用比例与重置时间"><button type="button" className="secondary" disabled={loading} onClick={onRefresh}><IconRefresh />{loading ? "刷新中..." : "刷新余量"}</button></SettingsRow>
      <Note value={err} />
      {!err && !available && <Note tone="bare" value={reasons[String(pick(obj(data), "reason") || "")] || (loading ? "读取中…" : "订阅余量不可用。")} />}
      {available && children}
    </SettingsSection>;
  };

  return <div className="nw-tab">
    <div className="nw-bar">
      <Segmented<EngineKey> value={engine} onChange={setEngine} options={(["claude", "codex"] as const).map((key) => ({
        value: key, label: <span className="nw-seg-l"><i className={`dot ${tone(key)}`} />{LABEL[key]}<small className="mono">{installed?.[key] || ""}</small></span>,
      }))} />
      <span className="sp" />
      <button type="button" className="secondary sm" disabled={busy} onClick={() => { void loadSettings(true); void loadUsage(); void loadCodexUsage(); }}><IconRefresh />刷新诊断</button>
    </div>
    {error && <div className="error-bar" role="alert"><span>{error}</span></div>}
    {settingsError && <Card><Note value={settingsError} /></Card>}

    <SettingsSection title={`${label} 状态`}>
      <SettingsRow label="版本" desc={stale ? `最新 ${newest}，更新时该引擎正在跑的任务会中断` : newest && version ? "已是最新" : undefined}>
        <span className="mono">{version || "版本未知"}</span>
        {stale && <span className="nw-upd">可更新</span>}
        {stale && <button type="button" className="secondary sm" onClick={() => onUpgrade(engine)}>更新…</button>}
      </SettingsRow>
      <SettingsRow label="认证模式"><span className="tag">{mode || "不可用"}</span><StatusDot tone={tone(engine)}>{pick(state, "status") || "不可用"}</StatusDot></SettingsRow>
      <SettingsRow label="凭据"><Val>{pick(sub, "configured") === true ? (mode === "gateway" ? "已同步，当前未使用" : "已配置") : mode === "gateway" && pick(state, "ready") ? "网关凭据就绪" : "未配置"}</Val></SettingsRow>
      {engine === "claude"
        ? <SettingsRow label="订阅类型"><Val>{pick(sub, "subscription_type") || "不可用"}</Val></SettingsRow>
        : <><SettingsRow label="账号"><Val><span className="mono">{pick(sub, "account_id") || "不可用"}</span></Val></SettingsRow><SettingsRow label="套餐"><Val>{pick(sub, "plan_type") || "不可用"}</Val></SettingsRow></>}
      <SettingsRow label="凭据过期时间"><Val>{time(pick(sub, "expires_at"))}</Val></SettingsRow>
      <SettingsRow label="宿主登录目录"><Val>{pick(sub, "host_store.mounted") === true ? (pick(sub, "host_store.writable") === true ? "已挂载，可写" : "已挂载，不可写") : "未挂载"}{engine === "codex" && pick(sub, "host_store.path") ? <><br /><span className="muted mono">{String(pick(sub, "host_store.path"))}</span></> : null}</Val></SettingsRow>
      {pick(state, "error") && <Note value={String(pick(state, "error"))} />}
      {mode === "gateway" && pick(sub, "configured") === true && <Note value={`${label} 订阅已同步，但当前是网关认证。到「设置 → 模型与认证」切换后才会使用。`} />}
      {pick(sub, "host_store.mounted") === true && pick(sub, "host_store.writable") !== true && <Note value={String(pick(sub, "host_store.reason") || `宿主 ${label} 登录目录不可写，请以读写方式挂载 ${cred.dir}。`)} />}
    </SettingsSection>

    {engine === "claude"
      ? usageBlock("Claude 订阅余量", usage, usageError, usageLoading, USAGE_REASONS, () => void loadUsage(true), <>
        <SettingsRow label="套餐"><Val>{pick(obj(usage), "subscriptionType") || "不可用"}</Val></SettingsRow>
        <SettingsRow label="采集时间"><Val>{time(pick(obj(usage), "updatedAt"))}</Val></SettingsRow>
        <QuotaRow label="5 小时窗口" window={pick(obj(usage), "fiveHour")} /><QuotaRow label="本周总额" window={pick(obj(usage), "sevenDay")} />
        {rowsOf(obj(usage), "scoped").map((row, index) => <QuotaRow key={index} label={`本周 · ${pick(row, "modelDisplayName") || "未知模型"}`} window={row} />)}
        {pick(obj(usage), "extraUsage.isEnabled") === true && <QuotaRow label="额外用量（usage credits）" window={obj(pick(obj(usage), "extraUsage"))} />}
      </>)
      : usageBlock("Codex 订阅余量", codexUsage as AdminData | null, codexUsageError, codexUsageLoading, CODEX_USAGE_REASONS, () => void loadCodexUsage(), codexQuota && <>
        {codexQuota.rate_limit?.limit_reached && <Note value="已触达 Codex 订阅用量上限，等窗口重置后才能继续用。" />}
        <SettingsRow label="套餐"><Val>{codexQuota.plan_type || "不可用"}</Val></SettingsRow>
        <SettingsRow label="额度（credits）"><Val>{codexCredits(codexQuota.credits)}</Val></SettingsRow>
        <QuotaRow label="5 小时窗口" window={codexQuota.rate_limit?.primary_window} usedKey="used_percent" resetKey="reset_at" />
        <QuotaRow label="7 天窗口" window={codexQuota.rate_limit?.secondary_window} usedKey="used_percent" resetKey="reset_at" />
      </>)}

    <SettingsSection title="凭据管理">
      <SettingsRow label="订阅凭据" desc={`节点上 ${cred.dir} 的登录凭据`}>
        <button type="button" className="secondary" disabled={busy} onClick={() => void action(() => cred.sync(token!, nodeId), `已从节点 ${label} 登录同步凭据`)}>从节点 {label} 登录同步</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => void action(() => cred.verify(token!, nodeId), `${label} 凭据验证通过`)}>验证凭据</button>
        <button type="button" className="danger" disabled={busy} onClick={() => setConfirmClear(engine)}>清除凭据</button>
      </SettingsRow>
    </SettingsSection>

    <section className="sec">
      <div className="nd-sec-head">
        <div><h2>{label} 模型目录</h2><p>来源 {bucket.source ? enumLabel(bucket.source) : "还没探过"} · {bucket.count ?? "不可用"} 个模型</p></div>
        <button type="button" className="secondary" disabled={busy} onClick={() => void action(() => refreshNodeModelCatalog(token!, nodeId), "模型目录已重新探测")}><IconRefresh />重新探测目录</button>
      </div>
      <Card pad={false} className="grid nd-models">
        {bucket.error && <Note value={String(bucket.error)} />}
        <div className="gr th"><span>模型</span><span>显示名</span><span>上下文</span><span>默认 effort</span><span>连接测试</span></div>
        {bucket.models.map((model) => {
          const id = String(model.id || model.name || "");
          return <div className="gr" key={id}>
            <span className="c"><code>{id}</code></span><span className="c">{model.display_name || model.name || "-"}</span>
            <span className="c">{number(model.context_window)?.toLocaleString("zh-CN") || "不可用"}</span><span className="c">{model.default_effort || "-"}</span>
            <button type="button" className="secondary sm" disabled={busy || !id} onClick={() => void action(async () => { const result = await testNodeModelConnection(token!, nodeId, id); if (!result?.ok) throw new Error(String(result?.detail || result?.code || `${id} 连接测试失败`)); }, `${id} 连接测试通过`)}>测试</button>
          </div>;
        })}
        {!bucket.models.length && <EmptyState>节点未返回 {label} 模型目录</EmptyState>}
      </Card>
    </section>

    <ConfirmDialog
      open={!!confirmClear}
      title={`清除节点 ${confirmClear ? LABEL[confirmClear] : ""} 登录？`}
      body={confirmClear === "codex"
        ? <p className="muted">会删除节点挂载目录里的 Codex 登录文件（auth.json），订阅模式下还会停掉正在跑的 Codex 进程。之后要在物理机重新执行 codex login，再点「从节点 Codex 登录同步」。</p>
        : <p className="muted">会清除节点上同步的 Claude 订阅登录凭据。之后要重新登录 Claude，再点「从节点 Claude 登录同步」。</p>}
      confirmLabel="确认清除"
      danger
      busy={busy}
      onConfirm={() => { const key = confirmClear; setConfirmClear(null); if (key) void action(() => CREDENTIALS[key].clear(token!, nodeId), `${LABEL[key]} 凭据已清除`); }}
      onCancel={() => setConfirmClear(null)}
    />
  </div>;
}
