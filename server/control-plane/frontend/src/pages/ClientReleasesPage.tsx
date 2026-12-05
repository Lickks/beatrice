import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { listClientLogs, rpc, type ClientLogUpload } from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import { BackLink, Card, DetailPage, EmptyState, ErrorBar, PageBody, PageHeader, Segmented, Stat, Stats, Toolbar, usePersistedState } from "../components/ui";
import { IconBox, IconFile, IconLayers, IconPlus, IconRefresh, IconX } from "../icons";
import "../styles/insights.css";
import { errText } from "./insights/format";
import { deviceSpread, versionLabel } from "./insights/clients";
import ReleaseEditor from "./releases/ReleaseEditor";
import { PLATFORMS, releaseList, statusOf, type Release } from "./releases/model";

/** 列表页 → 详情页：没有查询参数是版本列表，`?v=<版本>` 进版本详情，`?new=1` 新建。 */
/** 列表右侧：当前对外的版本，一眼看到发布日期、各平台安装包和中文公告的要点。 */
/** 装机分布：近 14 天上报过日志的设备，各自最后在用的版本。当前版本那根高亮，比它旧的标「待升级」。 */
function Adoption({ uploads, current }: { uploads: ClientLogUpload[] | null; current: string | null }) {
  if (!uploads) return <p className="muted rel-none">正在读设备上报…</p>;
  const { total, rows } = deviceSpread(uploads);
  if (!total) return <p className="muted rel-none">近 14 天没有设备上报</p>;
  const onCurrent = rows.find((r) => r.version === current)?.n || 0;
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <>
      <div className="adopt-head">
        <b>{Math.round((onCurrent / total) * 100)}%</b>
        <span>的设备已在当前版本（{onCurrent} / {total} 台）</span>
      </div>
      <ul className="adopt">
        {rows.map((r) => (
          <li key={r.version} className={r.version === current ? "cur" : ""}>
            <span className="adopt-v">{versionLabel(r.version)}</span>
            <span className="adopt-track"><i style={{ width: `${(r.n / max) * 100}%` }} /></span>
            <span className="adopt-n">{r.n} 台</span>
          </li>
        ))}
      </ul>
      <p className="muted rel-none">按近 14 天上报过日志的设备算，没上报的设备看不到</p>
    </>
  );
}

function CurrentRelease({ release, onOpen, uploads }: { release: Release | null; onOpen: (version: string) => void; uploads: ClientLogUpload[] | null }) {
  if (!release) return <aside className="card rel-aside"><h3>当前版本</h3><EmptyState>还没有发布过版本</EmptyState></aside>;
  const topics = (release.contentByLocale?.["zh-CN"]?.topics || []).filter((t) => t.title || t.text);
  return (
    <aside className="card rel-aside">
      <h3>当前版本</h3>
      <div className="rel-aside-ver"><b className="mono">v{release.version}</b><span className="badge ok">当前版本</span></div>
      <dl className="nodes-facts">
        <div><dt>发布日期</dt><dd>{release.date || "—"}</dd></div>
        <div><dt>安装包</dt><dd>{PLATFORMS.filter((p) => release.assets?.[p]).length} / {PLATFORMS.length} 个平台</dd></div>
      </dl>
      <div className="rel-plats col">
        {PLATFORMS.map((p) => <span key={p} className={`tag${release.assets?.[p] ? " ok" : " off"}`}>{p}{release.assets?.[p] ? "" : " · 未上传"}</span>)}
      </div>
      <h3>装机分布</h3>
      <Adoption uploads={uploads} current={release.version} />
      <h3>中文公告</h3>
      {topics.length ? <ul className="rel-topics">{topics.slice(0, 5).map((t, i) => <li key={t.id || i}>{t.emoji ? `${t.emoji} ` : ""}{t.title || t.text}</li>)}</ul> : <p className="muted rel-none">还没写公告</p>}
      <button type="button" className="secondary" onClick={() => onOpen(release.version)}>查看与编辑 →</button>
    </aside>
  );
}

const SHARED_UPDATE_RULES_MAX = 256;
const SHARED_UPDATE_DIRECTORY_MAX = 512;
const RELEASE_PLATFORM_LABELS: Record<(typeof PLATFORMS)[number], string> = {
  "win32-x64": "Windows x64",
  "win32-arm64": "Windows arm64",
  "darwin-x64": "macOS x64",
  "darwin-arm64": "macOS arm64",
};

type SharedUpdateRule = { network: string; platform: (typeof PLATFORMS)[number]; directory: string | null };
type SharedUpdateRuleRow = SharedUpdateRule & { id: number };

function SharedUpdateRules({ token }: { token: string }) {
  const [saved, setSaved] = useState<string | null>(null);
  const [rows, setRows] = useState<SharedUpdateRuleRow[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const nextId = useRef(0);
  const accept = useCallback((rules: SharedUpdateRule[]) => {
    setSaved(JSON.stringify(rules));
    setRows(rules.map(rule => ({ ...rule, id: nextId.current++ })));
  }, []);

  const load = useCallback(async () => {
    setError("");
    try {
      accept(await rpc<SharedUpdateRule[]>(token, "admin_client_release_get_shared_update_rules"));
    } catch (e) {
      setError(errText(e));
    }
  }, [accept, token]);
  useEffect(() => { void load(); }, [load]);

  const rules = rows.map(({ network, platform, directory }) => ({ network, platform, directory }));
  const save = async () => {
    setSaving(true);
    setError("");
    try {
      accept(await rpc<SharedUpdateRule[]>(token, "admin_client_release_set_shared_update_rules", { rules }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const edit = (id: number, change: Partial<SharedUpdateRule>) => {
    setRows(current => current.map(rule => rule.id === id ? { ...rule, ...change } : rule));
  };

  return (
    <Card>
      <form className="shared-update-rules" aria-label="共享盘热更新规则" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <h3>共享盘热更新规则</h3>
        {rows.some(rule => rule.directory === null) && (
          <p className="muted">待配置的网段沿用共享盘覆盖安装。填写目录并保存后启用热更新。</p>
        )}
        {rows.map((rule, index) => (
          <fieldset key={rule.id} className="shared-update-rule" aria-label={`规则 ${index + 1}`} disabled={saving}>
            <label className="field">
              网段
              <input value={rule.network} onChange={event => edit(rule.id, { network: event.target.value })}
                placeholder="10.0.9.0/24" maxLength={64} required />
            </label>
            <label className="field">
              平台
              <select value={rule.platform} onChange={event => edit(rule.id, {
                platform: event.target.value as SharedUpdateRule["platform"], directory: "",
              })}>
                {PLATFORMS.map(platform => <option key={platform} value={platform}>{RELEASE_PLATFORM_LABELS[platform]}</option>)}
              </select>
            </label>
            <label className="field">
              共享盘目录
              <input value={rule.directory ?? ""} onChange={event => edit(rule.id, {
                directory: event.target.value || (rule.directory === null ? null : ""),
              })} maxLength={SHARED_UPDATE_DIRECTORY_MAX} required={rule.directory !== null}
                placeholder={rule.directory === null ? "待配置" : rule.platform.startsWith("win32-")
                  ? "\\\\fileserver\\公共软件\\AI\\beatrice" : "/Volumes/公共软件/AI/beatrice"} />
            </label>
            <button type="button" className="secondary" aria-label={`删除规则 ${index + 1}`}
              onClick={() => setRows(current => current.filter(row => row.id !== rule.id))}>删除</button>
          </fieldset>
        ))}
        {error && <ErrorBar onRetry={saved === null ? () => void load() : undefined}>{error}</ErrorBar>}
        <div className="shared-update-actions">
          <button type="button" className="secondary" disabled={saved === null || saving || rows.length >= SHARED_UPDATE_RULES_MAX}
            onClick={() => {
              const id = nextId.current++;
              setRows(current => [...current, { id, network: "", platform: "win32-x64", directory: "" }]);
            }}><IconPlus />添加规则</button>
          <button type="submit" disabled={saved === null || JSON.stringify(rules) === saved || saving}>
            {saving ? "保存中…" : "保存规则"}
          </button>
        </div>
      </form>
    </Card>
  );
}

export default function ClientReleasesPage() {
  const { token } = useAuth();
  const [params, setParams] = useSearchParams();
  const [rows, setRows] = useState<Release[]>([]);
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState("");
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState<{ v?: string; isNew?: boolean; back?: boolean } | null>(null);
  const [uploads, setUploads] = useState<ClientLogUpload[] | null>(null);
  useEffect(() => {
    if (!token) return;
    listClientLogs(token, { limit: 500 }).then((r) => setUploads(r.uploads || []), () => setUploads([]));
  }, [token]);

  // 草稿在前,然后是当前分发版本,其余按日期倒序
  const sorted = useMemo(() => {
    const rank = (r: Release) => (r.status === "draft" ? 0 : r.version === currentVersion ? 1 : 2);
    return [...rows].sort((a, b) => rank(a) - rank(b) || (b.date || "").localeCompare(a.date || "") || b.version.localeCompare(a.version, undefined, { numeric: true }));
  }, [rows, currentVersion]);

  const creating = params.get("new") === "1";
  const selected = creating ? null : params.get("v");

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setErr("");
    try {
      const result = releaseList(await rpc(token, "admin_client_release_list"));
      setRows(result.items);
      setCurrentVersion(result.currentVersion);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setLoading(false);
      setLoaded(true);
    }
  }, [token]);
  useEffect(() => {
    void load();
  }, [load]);

  const nav = (t: { v?: string; isNew?: boolean; back?: boolean }) => setParams(t.isNew ? { new: "1" } : t.back ? {} : { v: t.v ?? "" });
  const go = (target: { v?: string; isNew?: boolean; back?: boolean }) => {
    if (dirty) return setPending(target);
    setDirty(false);
    nav(target);
  };
  const confirmLeave = () => {
    if (pending) nav(pending);
    setDirty(false);
    setPending(null);
  };
  // 返回链接是普通 Link：有未保存修改时先拦下来问
  const guardBack = (event: React.MouseEvent) => {
    if (!dirty) return;
    event.preventDefault();
    setPending({ back: true });
  };

  const release = selected ? rows.find((r) => r.version === selected) ?? null : null;
  const missing = Boolean(selected) && loaded && !loading && !release;

  const refreshBtn = (
    <button className="icon-btn" onClick={() => void load()} disabled={loading} title="刷新" type="button">
      <IconRefresh />
    </button>
  );
  const detail = creating || selected;
  const count = (status: Release["status"]) => rows.filter((r) => r.status === status).length;
  // 默认只看还有效的版本（已发布 + 草稿），撤回的历史版本切到「已撤回」再看
  const [scope, setScope] = usePersistedState<"live" | Release["status"] | "all">("releases.scope", "live");
  const shown = sorted.filter((r) => (scope === "all" ? true : scope === "live" ? r.status !== "withdrawn" : r.status === scope));

  return (
    <>
      {detail ? (
        <PageBody>
          <DetailPage>
            <div onClickCapture={guardBack}>
              <BackLink to="/client-releases">客户端发版</BackLink>
            </div>
            {err && <ErrorBar onRetry={() => void load()}>{err}</ErrorBar>}
            {token && creating && <ReleaseEditor key="new" token={token} release={null} currentVersion={currentVersion} onSaved={(v) => { setDirty(false); void load(); setParams({ v }); }} onChanged={() => void load()} onDirty={setDirty} />}
            {token && release && <ReleaseEditor key={release.version} token={token} release={release} currentVersion={currentVersion} onSaved={() => void load()} onChanged={() => void load()} onDirty={setDirty} uploads={uploads} />}
            {selected && !release && !missing && <Card><EmptyState loading>加载中…</EmptyState></Card>}
            {missing && <Card><EmptyState>没有找到版本 {selected}。</EmptyState></Card>}
          </DetailPage>
        </PageBody>
      ) : (
        <>
          <PageHeader
            title="客户端发版"
            count={loaded ? rows.length : undefined}
            busy={loading && rows.length > 0}
            actions={
              <>
                {refreshBtn}
                <button type="button" onClick={() => go({ isNew: true })}>
                  <IconPlus />
                  新建发版
                </button>
              </>
            }
          />
          <PageBody>
            {err && <ErrorBar onRetry={() => void load()}>{err}</ErrorBar>}
            <Stats>
              <Stat icon={<IconBox />} tone={currentVersion ? undefined : "warn"} label="已发布" value={count("published")} sub={currentVersion ? `当前对外 v${currentVersion}` : "还没有发布过版本"} />
              <Stat icon={<IconFile />} label="草稿" value={count("draft")} />
              <Stat icon={<IconX />} label="已撤回" value={count("withdrawn")} />
              <Stat icon={<IconLayers />} label="版本总数" value={rows.length} />
            </Stats>
            {token && <SharedUpdateRules key={token} token={token} />}
            {rows.length ? (
              <div className="rel-split">
              <div className="rel-split-main">
              <Toolbar end={<span className="toolbar-count">{shown.length} 个版本</span>}>
                <Segmented
                  value={scope}
                  onChange={setScope}
                  options={[
                    { value: "live", label: `有效 ${rows.length - count("withdrawn")}` },
                    { value: "draft", label: `草稿 ${count("draft")}` },
                    { value: "published", label: `已发布 ${count("published")}` },
                    { value: "withdrawn", label: `已撤回 ${count("withdrawn")}` },
                    { value: "all", label: `全部 ${rows.length}` },
                  ]}
                />
              </Toolbar>
              <div className="ltable">
                <table>
                  <thead>
                    <tr>
                      <th>版本</th>
                      <th>状态</th>
                      <th>发布日期</th>
                      <th>已上传平台</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((r) => {
                      const st = statusOf(r, r.version === currentVersion);
                      const have = PLATFORMS.filter((p) => r.assets?.[p]);
                      return (
                        <tr key={r.version} className="clickable" onClick={() => go({ v: r.version })}>
                          <td><div className="cell-main"><b className="mono">v{r.version}</b></div></td>
                          <td><span className={`badge ${st.tone === "ok" ? "ok" : st.tone === "warn" ? "warn" : "neutral"}`}>{st.label}</span></td>
                          <td className="num-l">{r.date || "—"}</td>
                          <td>
                            <span className="rel-plats">
                              {PLATFORMS.map((p) => <span key={p} className={`tag${have.includes(p) ? " ok" : " off"}`} title={have.includes(p) ? "已上传" : "未上传"}>{p}</span>)}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {!shown.length && <EmptyState>这一类下没有版本</EmptyState>}
              </div>
              </div>
              <CurrentRelease release={rows.find((r) => r.version === currentVersion) ?? null} onOpen={(v) => go({ v })} uploads={uploads} />
              </div>
            ) : (
              <EmptyState loading={loading}>{loaded ? "还没有版本" : undefined}</EmptyState>
            )}
          </PageBody>
        </>
      )}

      <ConfirmDialog
        open={pending !== null}
        title="放弃未保存的修改"
        body="当前版本有未保存的修改，切换后会丢失。"
        confirmLabel="放弃并切换"
        danger
        onConfirm={confirmLeave}
        onCancel={() => setPending(null)}
      />
    </>
  );
}
