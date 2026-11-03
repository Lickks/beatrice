// 节点详情「引擎与认证」分区：Claude Code 与 Codex 并列对照、订阅余量、订阅账号池、模型目录。
// 引擎状态、账号池、目录都来自节点设置接口（contract.md）。
import { useState } from "react";
import {
  MODEL_ENGINE_LABELS,
  refreshNodeModelCatalog,
  testNodeModelConnection,
  type AdminData,
  type EngineKey,
  type ModelEngine,
} from "../../api";
import { useAuth } from "../../auth";
import { fmtPercent, fmtTime, hhmm, parseTime } from "../../format";
import { NodeBar } from "./NodeBar";
import { friendlyError } from "../../errors";
import { enumLabel } from "../../labels";
import { Copyable, MoreMenu, RelTime, Segmented, StatusMark, Table, useToast } from "../../ui";
import type { Column, MenuItem } from "../../ui";
import {
  ENGINES,
  ENGINE_SHORT,
  ENGINE_TITLE,
  authSummary,
  credentialText,
  engineState,
  hostStoreText,
  subOf,
} from "./nodeData";

export type Read<T> = { data?: T; error?: string | null };

/** primary 为 null 表示头部已给出同一动作，引擎格里不再重复。 */
export type EngineActionSet = { primary: { label: string; onClick: () => void } | null; menu: MenuItem[] };

type Props = {
  nodeId: string;
  settings: Read<AdminData> | undefined;
  usage: Record<EngineKey, Read<unknown> | undefined>;
  versionOf: (e: EngineKey) => string | null | undefined;
  updateOf: (e: EngineKey) => boolean;
  targetOf: (e: EngineKey) => string | undefined;
  actionsOf: (e: EngineKey) => EngineActionSet;
  onCatalogChanged: () => void;
};

/** 订阅余量窗口（Claude：utilization 百分比 + resetsAt 秒；Codex：used_percent + reset_at 秒）。 */
type Window = { pct: number | null; resetSec: number | null };

const READ_FAIL_CODEX: Record<string, string> = {
  gateway_mode_no_subscription: "节点 Codex 当前是网关认证，没有订阅余量可看。",
  codex_usage_unavailable:
    "暂时读不到 Codex 订阅余量：节点还没同步 Codex 登录，或上游读取失败，稍后再刷新。",
};

const READ_FAIL_CLAUDE: Record<string, string> = {
  gateway: "节点当前是网关认证，没有订阅余量可看。",
  missing_credentials: "节点还没有同步 Claude 登录凭据。",
  unauthorized: "订阅凭据已失效，请重新同步节点 Claude 登录。",
  rate_limited: "上游用量端点限流，稍后再刷新。",
  empty: "上游没有返回可解析的用量窗口。",
};

const pctOf = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function resetText(sec: number | null): string | null {
  const d = parseTime(sec);
  return d ? `重置于 ${fmtTime(d)}` : null;
}

function WindowRow({ label, w }: { label: string; w: Window | null }) {
  return (
    <div className="node-usage-row">
      <span className="muted">{label}</span>
      {w && w.pct != null ? (
        <>
          <span className="node-usage-meter">
            <NodeBar value={w.pct} text={`已用 ${Math.round(w.pct)}%`} />
          </span>
          <span className="muted">{resetText(w.resetSec) ?? ""}</span>
        </>
      ) : (
        <>
          <span className="muted">不可用</span>
          <span />
        </>
      )}
    </div>
  );
}

function CodexUsageView({ data }: { data: AdminData }) {
  if (data.available === false) {
    return <p className="muted">{READ_FAIL_CODEX[String(data.reason ?? "")] ?? "订阅余量不可用。"}</p>;
  }
  const rate = (data.rate_limit ?? {}) as AdminData;
  const win = (w: unknown): Window | null => {
    if (!w || typeof w !== "object") return null;
    const o = w as AdminData;
    return { pct: pctOf(o.used_percent), resetSec: pctOf(o.reset_at) };
  };
  const credits = (data.credits ?? null) as AdminData | null;
  const creditText = !credits
    ? "不可用"
    : credits.unlimited
      ? "不限"
      : credits.has_credits === false
        ? "无"
        : credits.balance != null
          ? String(credits.balance)
          : "不可用";
  return (
    <div className="node-usage">
      {rate.limit_reached === true && (
        <StatusMark tone="warn">已触达 Codex 订阅用量上限，等窗口重置后才能继续用。</StatusMark>
      )}
      <WindowRow label="5 小时窗口" w={win(rate.primary_window)} />
      <WindowRow label="7 天窗口" w={win(rate.secondary_window)} />
      <div className="node-usage-row">
        <span className="muted">额度（credits）</span>
        <span>{creditText}</span>
        <span />
      </div>
    </div>
  );
}

type ClaudeWindow = AdminData & { modelDisplayName?: string; isEnabled?: boolean };

function ClaudeUsageView({ data }: { data: AdminData }) {
  if (data.available === false) {
    return <p className="muted">{READ_FAIL_CLAUDE[String(data.reason ?? "")] ?? "订阅余量不可用。"}</p>;
  }
  const toWin = (w: unknown): Window | null => {
    if (!w || typeof w !== "object") return null;
    const o = w as AdminData;
    return { pct: pctOf(o.utilization), resetSec: pctOf(o.resetsAt) };
  };
  const scoped = Array.isArray(data.scoped) ? (data.scoped as ClaudeWindow[]) : [];
  const extra = (data.extraUsage ?? null) as ClaudeWindow | null;
  const rows: { label: string; w: Window | null }[] = [
    { label: "5 小时窗口", w: toWin(data.fiveHour) },
    { label: "本周总额", w: toWin(data.sevenDay) },
    ...scoped.map((s) => ({ label: `本周 · ${String(s.modelDisplayName ?? "")}`, w: toWin(s) })),
  ];
  if (extra?.isEnabled) rows.push({ label: "额外用量", w: toWin(extra) });
  return (
    <div className="node-usage">
      {rows.map((r) => (
        <WindowRow key={r.label} label={r.label} w={r.w} />
      ))}
      {data.updatedAt ? (
        <span className="muted">
          采集于 <RelTime value={data.updatedAt as string} />
        </span>
      ) : null}
    </div>
  );
}

type PoolRow = { account: string; configured: boolean; five: number | null; exhausted: number | null; operators: number | null };

function poolRows(state: AdminData | undefined): PoolRow[] {
  const pool = Array.isArray(state?.pool) ? (state!.pool as AdminData[]) : [];
  return pool.map((p) => ({
    account: String(p.account ?? "—"),
    configured: p.configured === true,
    five: pctOf(p.five_hour),
    exhausted: pctOf(p.exhausted_until),
    operators: pctOf(p.operators),
  }));
}

function PoolTable({ rows }: { rows: PoolRow[] }) {
  const columns: Column<PoolRow>[] = [
    { key: "account", title: "账号", render: (r) => r.account },
    {
      key: "login",
      title: "登录",
      render: (r) => (r.configured ? "已登录" : "未登录"),
    },
    {
      key: "five",
      title: "5 小时用量",
      align: "right",
      render: (r) => (r.five == null ? "未知" : fmtPercent(r.five)),
    },
    {
      key: "state",
      title: "状态",
      render: (r) => {
        if (!r.configured) return <StatusMark tone="bad">不可用</StatusMark>;
        if (r.exhausted != null) {
          const d = parseTime(r.exhausted);
          return <StatusMark tone="warn">{`用满，${d ? hhmm(d) : "—"} 重置`}</StatusMark>;
        }
        return <StatusMark tone="ok">可用</StatusMark>;
      },
    },
    { key: "operators", title: "分到的用户", align: "right", render: (r) => r.operators ?? "—" },
  ];
  return (
    <div className="node-pool">
      <h3>订阅账号池</h3>
      <p className="muted node-engine-note">用户按账号分，号用满了节点自动把人挪走。</p>
      <Table<PoolRow> label="订阅账号池" columns={columns} rows={rows} rowKey={(r) => r.account} emptyText="" />
    </div>
  );
}

type CatalogModel = AdminData;

export function EnginesPanel(props: Props) {
  const { nodeId, settings, usage, versionOf, updateOf, targetOf, actionsOf, onCatalogChanged } = props;
  const token = useAuth().token ?? "";
  const notify = useToast();
  const [catEngine, setCatEngine] = useState<ModelEngine>("claude");
  const [testing, setTesting] = useState<string | null>(null);
  const [reprobing, setReprobing] = useState(false);

  const catalogOf = (e: EngineKey): AdminData | undefined => {
    const key = e === "claude" ? "catalog" : "codex_catalog";
    const v = settings?.data?.[key];
    return v && typeof v === "object" ? (v as AdminData) : undefined;
  };
  const catalog = catalogOf(catEngine);
  const models = Array.isArray(catalog?.models) ? (catalog!.models as CatalogModel[]) : [];
  const modelCount = typeof catalog?.model_count === "number" ? catalog.model_count : models.length;

  async function runTest(modelId: string) {
    setTesting(modelId);
    try {
      const res = await testNodeModelConnection(token, nodeId, catEngine, modelId);
      if (res && res.ok === false) throw new Error(String(res.error || res.detail || "连接测试失败"));
      notify({ text: `${modelId} 连接测试通过` });
    } catch (e) {
      notify({ text: friendlyError(e), tone: "error" });
    } finally {
      setTesting(null);
    }
  }

  async function reprobe() {
    setReprobing(true);
    try {
      await refreshNodeModelCatalog(token, nodeId);
      notify({ text: "模型目录已重新探测" });
      onCatalogChanged();
    } catch (e) {
      notify({ text: friendlyError(e), tone: "error" });
    } finally {
      setReprobing(false);
    }
  }

  const modelColumns: Column<CatalogModel>[] = [
    { key: "id", title: "模型", render: (m) => <Copyable value={String(m.id)} mono>{String(m.id)}</Copyable> },
    { key: "name", title: "显示名", render: (m) => String(m.display_name ?? m.name ?? "—") },
    {
      key: "ctx",
      title: "上下文",
      align: "right",
      render: (m) => (typeof m.context_window === "number" ? m.context_window.toLocaleString("zh-CN") : "不可用"),
    },
    { key: "effort", title: "默认推理档位", render: (m) => (m.default_effort ? String(m.default_effort) : "—") },
    {
      key: "test",
      title: "",
      align: "right",
      render: (m) => (
        <button type="button" className="btn" disabled={testing !== null} onClick={() => void runTest(String(m.id))}>
          {testing === String(m.id) ? "测试中…" : "连接测试"}
        </button>
      ),
    },
  ];

  return (
    <div className="node-engines">
      <div className="node-engine-grid">
        {ENGINES.map((e) => {
          const state = engineState(settings?.data, e);
          const sum = authSummary(state);
          const acts = actionsOf(e);
          const sub = subOf(state);
          const hs = (sub.host_store ?? {}) as AdminData;
          const hostWarn = !!hs.mounted && !hs.writable;
          const gatewaySynced = state?.mode === "gateway" && !!sub.configured;
          const usageRead = usage[e];
          const pool = poolRows(state);
          return (
            <section key={e} className="node-engine-card">
              <div className="node-engine-head">
                <h2>{ENGINE_TITLE[e]}</h2>
                <span className="mono">{versionOf(e) || "版本未知"}</span>
                {updateOf(e) && <span className="muted">{`可更新到 ${targetOf(e)}`}</span>}
              </div>
              <div className="node-engine-actions">
                {acts.primary && (
                  <button type="button" className="btn btn-primary" onClick={acts.primary.onClick}>
                    {acts.primary.label}
                  </button>
                )}
                <MoreMenu items={acts.menu} label={`${ENGINE_SHORT[e]} 的更多操作`} />
              </div>

              {!state ? (
                <StatusMark tone="off">{settings?.error ? `引擎状态不可用：${settings.error}` : "引擎状态未知"}</StatusMark>
              ) : (
                <dl className="node-engine-facts">
                  <div>
                    <dt>认证模式</dt>
                    <dd>{sum.mode}</dd>
                  </div>
                  <div>
                    <dt>状态</dt>
                    <dd>
                      {sum.ready ? <StatusMark tone="ok">就绪</StatusMark> : <StatusMark tone="bad">故障</StatusMark>}
                    </dd>
                  </div>
                  <div>
                    <dt>凭据</dt>
                    <dd>{credentialText(state)}</dd>
                  </div>
                  <div>
                    <dt>{e === "claude" ? "订阅类型" : "套餐"}</dt>
                    <dd>{String((e === "claude" ? sub.subscription_type : sub.plan_type) ?? "—")}</dd>
                  </div>
                  <div>
                    <dt>凭据过期时间</dt>
                    <dd>
                      <RelTime value={sub.expires_at ?? null} />
                    </dd>
                  </div>
                  <div>
                    <dt>宿主登录目录</dt>
                    <dd>{hostStoreText(state)}</dd>
                  </div>
                  {e === "codex" && (
                    <div>
                      <dt>账号</dt>
                      <dd>
                        {sub.account_id ? (
                          <Copyable value={String(sub.account_id)} mono>
                            {String(sub.account_id)}
                          </Copyable>
                        ) : (
                          "—"
                        )}
                      </dd>
                    </div>
                  )}
                </dl>
              )}

              {sum.error && <p className="tone-bad node-engine-note">{sum.error}</p>}
              {gatewaySynced && (
                <p className="muted node-engine-note">
                  {`${ENGINE_SHORT[e]} 订阅已同步，但当前是网关认证。到「设置 → 模型与认证」切换后才会使用。`}
                </p>
              )}
              {hostWarn && (
                <p className="tone-warn node-engine-note">
                  {hs.reason
                    ? String(hs.reason)
                    : `宿主 ${ENGINE_SHORT[e]} 登录目录不可写，请以读写方式挂载 ${String(hs.path ?? "登录目录")}。`}
                </p>
              )}

              {pool.length > 0 && <PoolTable rows={pool} />}

              <div className="node-engine-usage">
                <h3>订阅余量</h3>
                {!usageRead ? (
                  <p className="muted">读取中…</p>
                ) : usageRead.error ? (
                  <p className="muted">{`订阅余量不可用：${usageRead.error}`}</p>
                ) : usageRead.data === undefined ? (
                  <p className="muted">订阅余量不可用。</p>
                ) : e === "codex" ? (
                  <CodexUsageView data={usageRead.data as AdminData} />
                ) : (
                  <ClaudeUsageView data={usageRead.data as AdminData} />
                )}
              </div>
            </section>
          );
        })}
      </div>

      <section className="node-catalog">
        <div className="node-block-head">
          <h2>模型目录</h2>
          <span className="muted">
            {`${MODEL_ENGINE_LABELS[catEngine]} · 来源 ${enumLabel(catalog?.source as string | undefined, "还没探过")} · ${modelCount} 个模型`}
          </span>
          <span className="node-block-tools">
            <Segmented<ModelEngine>
              label="模型目录引擎"
              value={catEngine}
              options={ENGINES.map((e) => ({ value: e, label: MODEL_ENGINE_LABELS[e] }))}
              onChange={setCatEngine}
            />
            <button type="button" className="btn" disabled={reprobing} onClick={() => void reprobe()}>
              {reprobing ? "探测中…" : "重新探测目录"}
            </button>
          </span>
        </div>
        {settings?.error ? (
          <p className="tone-bad">{`目录不可用：${settings.error}`}</p>
        ) : catalog?.error ? (
          <p className="tone-bad">{String(catalog.error)}</p>
        ) : models.length === 0 ? (
          <p className="muted">{`节点未返回 ${ENGINE_SHORT[catEngine]} 模型目录`}</p>
        ) : (
          <Table<CatalogModel>
            label={`${ENGINE_SHORT[catEngine]} 模型目录`}
            columns={modelColumns}
            rows={models}
            rowKey={(m) => String(m.id)}
            emptyText=""
          />
        )}
      </section>
    </div>
  );
}
