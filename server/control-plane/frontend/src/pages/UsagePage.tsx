import { KeyboardEvent, ReactNode, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { barLabelStep, Card, EmptyState, ErrorBar, Meter, PageBody, PageHeader, Segmented, StatusDot, type Tone } from "../components/ui";
import { IconRefresh } from "../icons";
import "../styles/insights.css";

/** 总 token 用中文量级：万 / 亿（不用 k/M），与账号详情用量页一致 */
export function fmt(n: number) {
  const v = Number(n) || 0;
  const abs = Math.abs(v);
  if (abs >= 100_000_000) {
    const s = (v / 100_000_000).toFixed(2).replace(/\.?0+$/, "");
    return `${s}亿`;
  }
  const s = (v / 10_000).toFixed(2).replace(/\.?0+$/, "");
  return `${s}万`;
}

/** 完整数字（tooltip / 排行副行用），带千分位 */
export function fmtExact(n: number) {
  const v = Number(n) || 0;
  return Math.round(v).toLocaleString("en-US");
}

function fmtCost(n: number) {
  return `$${Number(n || 0).toFixed(4)}`;
}

// 缓存命中率 = 缓存命中 /（缓存命中 + 缓存写入 + 未命中的 input）
function fmtCacheHitRate(t: { input_tokens?: number; cache_read_tokens?: number; cache_creation_tokens?: number }) {
  const read = Number(t.cache_read_tokens || 0);
  const denom = read + Number(t.cache_creation_tokens || 0) + Number(t.input_tokens || 0);
  return denom > 0 ? `${((read / denom) * 100).toFixed(1)}%` : "—";
}

type DailyRow = {
  day: string;
  total_tokens: number;
  total_cost_usd?: number;
  turns?: number;
  sessions?: number;
  input_tokens?: number;
  output_tokens?: number;
};

type ModelRow = {
  engine: string;
  model: string;
  total_tokens: number;
  total_cost_usd: number;
  turns: number;
};

type OpRow = {
  operator: string;
  operator_id?: string;
  total_tokens: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  total_cost_usd: number;
  turns: number;
  node_count?: number;
  daily: DailyRow[];
};

type Totals = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  total_tokens?: number;
  total_cost_usd?: number;
  turns?: number;
  turns_with_usage?: number;
  sessions?: number;
  operators?: number;
};

type NodeRow = {
  node_id: string;
  name: string;
  status?: string;
  error?: string;
  totals: Totals;
  daily: DailyRow[];
  models: ModelRow[];
  per_operator: OpRow[];
};

type Overview = {
  days: number;
  start_date: string;
  end_date: string;
  granularity: "day" | "hour";
  totals: Totals;
  daily: DailyRow[];
  models: ModelRow[];
  per_operator: OpRow[];
  per_node: NodeRow[];
  node_failures?: Array<{ node_id: string; error: string }>;
  complete?: boolean;
};

const EMPTY_TOTALS: Totals = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  total_tokens: 0,
  total_cost_usd: 0,
  turns: 0,
  turns_with_usage: 0,
  sessions: 0,
  operators: 0,
};

function totalsFromOp(row?: OpRow | null): Totals {
  if (!row) return { ...EMPTY_TOTALS };
  return {
    ...EMPTY_TOTALS,
    input_tokens: row.input_tokens || 0,
    output_tokens: row.output_tokens || 0,
    cache_read_tokens: row.cache_read_tokens || 0,
    cache_creation_tokens: row.cache_creation_tokens || 0,
    total_tokens: row.total_tokens || 0,
    total_cost_usd: row.total_cost_usd || 0,
    turns: row.turns || 0,
    operators: 1,
  };
}


/** 把 "1.84亿" 拆成数字和量级，数字条里量级用小号灰字。 */
export function fmtParts(n: number): { num: string; unit: string } {
  const s = fmt(n);
  return { num: s.slice(0, -1), unit: s.slice(-1) };
}

export function todayISO() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

export function addDaysISO(iso: string, n: number) {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + n);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

function nodeStatusLabel(status?: string) {
  if (status === "online") return "在线";
  if (status === "degraded") return "降级";
  if (status === "offline") return "离线";
  return status || "未知";
}

function nodeStatusTone(status?: string, error?: string): Tone {
  if (error) return "bad";
  if (status === "online") return "ok";
  if (status === "degraded") return "warn";
  return "off";
}

const ENGINE_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex" };

function engineLabel(engine: string): string {
  return ENGINE_LABELS[engine] || engine || "未记录引擎";
}

/** 按引擎汇总模型行——「这笔钱烧在哪个引擎上」的直接答案。 */
function engineTotals(models: ModelRow[]) {
  const byEngine = new Map<string, { engine: string; total_tokens: number; total_cost_usd: number }>();
  for (const row of models) {
    const entry = byEngine.get(row.engine) || {
      engine: row.engine,
      total_tokens: 0,
      total_cost_usd: 0,
    };
    entry.total_tokens += row.total_tokens || 0;
    entry.total_cost_usd += row.total_cost_usd || 0;
    byEngine.set(row.engine, entry);
  }
  return [...byEngine.values()].sort((a, b) => b.total_tokens - a.total_tokens);
}

/** 网格表的一行；传 onClick 就整行可点（Enter 也行）。 */
function GridRow({ cols, onClick, children }: { cols: string; onClick?: () => void; children: ReactNode }) {
  if (!onClick) return <div className={`gr ${cols}`}>{children}</div>;
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter") onClick();
  };
  return (
    <div className={`gr clickable ${cols}`} onClick={onClick} onKeyDown={onKey} role="button" tabIndex={0}>
      {children}
    </div>
  );
}

/** 行内灰阶细线趋势，数据即该行的 daily 序列。 */
function MiniTrend({ daily, granularity }: { daily: DailyRow[]; granularity: "day" | "hour" }) {
  const max = Math.max(1, ...daily.map((row) => row.total_tokens || 0));
  const step = daily.length > 1 ? 100 / (daily.length - 1) : 0;
  const points = daily
    .map((row, i) => `${daily.length > 1 ? i * step : 50},${22 - ((row.total_tokens || 0) / max) * 20}`)
    .join(" ");
  return (
    <svg className="ins-spark" viewBox="0 0 100 24" preserveAspectRatio="none" role="img" aria-label="趋势">
      {daily.length > 0 && <polyline points={points} />}
      {daily.map((row, i) => (
        <rect key={row.day} x={Math.max(0, (daily.length > 1 ? i * step : 50) - step / 2)} y="0" width={Math.max(step, 4)} height="24">
          <title>{`${row.day}${granularity === "hour" ? "时" : ""}：${fmtExact(row.total_tokens || 0)} tokens`}</title>
        </rect>
      ))}
    </svg>
  );
}

function TokenMeter({ value, max }: { value: number; max: number }) {
  const pct = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  return (
    <span title={`${fmtExact(value)} tokens`} className="num">
      <Meter value={pct} label={fmt(value)} warnAt={101} badAt={101} />
    </span>
  );
}

function Title({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="sec-t">
      {children}
      {right}
    </div>
  );
}

function TrendCard({ data, daily }: { data: Overview; daily: DailyRow[] }) {
  const maxBar = Math.max(1, ...daily.map((row) => row.total_tokens || 0));
  const labelStep = barLabelStep(daily.length);
  return (
    <Card pad={false}>
      <Title>
        {data.granularity === "hour" ? "按小时趋势" : "按日趋势"}
        <span className="ins-sub">
          {data.granularity === "hour" ? `${data.start_date} 每小时` : `${data.start_date} 至 ${data.end_date}`}
        </span>
      </Title>
      {daily.length ? (
        <div className="bars">
          {daily.map((row, i) => {
            const h = Math.round(((row.total_tokens || 0) / maxBar) * 100);
            return (
              <div
                className="bar-col"
                key={row.day}
                title={`${row.day}：${fmtExact(row.total_tokens || 0)} tokens · $${Number(
                  row.total_cost_usd || 0,
                ).toFixed(4)} · ${row.turns || 0} turns`}
              >
                <div className="bar-plot">
                  <div className="bar-fill" style={{ height: `${Math.max(h, row.total_tokens ? 2 : 0)}%` }} />
                </div>
                <div className="bar-label">
                  {i % labelStep === 0 && <span>{data.granularity === "hour" ? `${row.day.slice(11)}时` : row.day.slice(5)}</span>}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <EmptyState>暂无趋势</EmptyState>
      )}
    </Card>
  );
}

function StatCards({ totals }: { totals: Totals }) {
  const turns = totals.turns || 0;
  const tokens = fmtParts(totals.total_tokens || 0);
  const parts = [
    { key: "input", label: "input", value: totals.input_tokens || 0, shade: "var(--t1)" },
    { key: "cache_read", label: "缓存命中", value: totals.cache_read_tokens || 0, shade: "color-mix(in srgb, var(--t1) 58%, transparent)" },
    { key: "cache_creation", label: "缓存写入", value: totals.cache_creation_tokens || 0, shade: "color-mix(in srgb, var(--t1) 34%, transparent)" },
    { key: "output", label: "output", value: totals.output_tokens || 0, shade: "color-mix(in srgb, var(--t1) 18%, transparent)" },
  ];
  const sum = parts.reduce((acc, p) => acc + p.value, 0);
  return (
    <Card pad={false}>
      <div className="stat-grid">
        <div className="stat-cell">
          <div className="l">cost (USD)</div>
          <div className="v">{fmtCost(totals.total_cost_usd || 0)}</div>
        </div>
        <div className="stat-cell">
          <div className="l">总 tokens</div>
          <div className="v" title={fmtExact(totals.total_tokens || 0)}>
            {tokens.num}
            <small>{tokens.unit}</small>
          </div>
          <div className="s">{turns} turns{turns > 0 ? ` · 平均 ${fmt((totals.total_tokens || 0) / turns)}/turn` : ""}</div>
        </div>
        <div className="stat-cell">
          <div className="l">活跃账号</div>
          <div className="v">{totals.operators || 0}</div>
        </div>
        <div className="stat-cell">
          <div className="l">缓存命中率</div>
          <div className="v">{fmtCacheHitRate(totals)}</div>
        </div>
      </div>
      <div className="ins-split">
        <div className="ins-split-bar">
          {parts.map((p) => (
            <div
              key={p.key}
              style={{ width: sum > 0 ? `${(p.value / sum) * 100}%` : "0%", background: p.shade }}
              title={`${p.label} ${fmtExact(p.value)}`}
            />
          ))}
        </div>
        <div className="ins-split-legend">
          {parts.map((p) => (
            <span key={p.key} className="it" title={fmtExact(p.value)}>
              <i style={{ background: p.shade }} />
              {p.label}
              <b>{fmt(p.value)}</b>
              <em>{sum > 0 ? `${((p.value / sum) * 100).toFixed(1)}%` : "—"}</em>
            </span>
          ))}
        </div>
      </div>
    </Card>
  );
}

const MODEL_COLS = "g-model";

function ModelList({ models }: { models: ModelRow[] }) {
  const maxModel = Math.max(1, ...models.map((row) => row.total_tokens || 0));
  const engines = engineTotals(models);
  return (
    <Card pad={false} className="grid ins-grid">
      <Title
        right={
          <span className="ins-legend">
            {engines.map((row) => (
              <span key={row.engine} title={fmtCost(row.total_cost_usd)}>
                {engineLabel(row.engine)} <b>{fmt(row.total_tokens)}</b>
              </span>
            ))}
          </span>
        }
      >
        模型消耗
      </Title>
      {models.length ? (
        <>
          <div className={`gr th ${MODEL_COLS}`}>
            <span>模型</span>
            <span>引擎</span>
            <span>Token</span>
            <span className="r">费用</span>
            <span className="r">turns</span>
          </div>
          {models.map((row) => (
            <GridRow key={`${row.engine}:${row.model}`} cols={MODEL_COLS}>
              <div className="name"><div className="t"><b>{row.model}</b></div></div>
              <span className="c">{engineLabel(row.engine)}</span>
              <TokenMeter value={row.total_tokens} max={maxModel} />
              <span className="c r num">{fmtCost(row.total_cost_usd)}</span>
              <span className="c r num">{row.turns || 0}</span>
            </GridRow>
          ))}
        </>
      ) : (
        <EmptyState>暂无模型用量</EmptyState>
      )}
    </Card>
  );
}

const NODE_COLS = "g-node";
const SPLIT_COLS = "g-split";
const OP_NODE_COLS = "g-opnode";
const OP_ALL_COLS = "g-opall";

export default function UsagePage() {
  const { token } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const nodeId = searchParams.get("node") || "";
  const operatorName = searchParams.get("op") || "";
  const [days, setDays] = useState(1);
  const [start, setStart] = useState(todayISO);
  const [end, setEnd] = useState(todayISO);
  const [data, setData] = useState<Overview | null>(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);

  const setScope = (next: { node?: string; op?: string }) => {
    const params = new URLSearchParams();
    if (next.node) params.set("node", next.node);
    if (next.op) params.set("op", next.op);
    setSearchParams(params, { replace: true });
  };

  const load = async () => {
    if (!token) return;
    if (start && end && start > end) {
      setErr("开始日期不能晚于结束日期");
      return;
    }
    setErr("");
    setLoading(true);
    try {
      const r = await rpc<Overview>(token, "admin_usage_overview", {
        days,
        start_date: start,
        end_date: end,
      });
      setData(r);
    } finally {
      setLoading(false);
    }
  };
  const retry = () => load().catch((e: any) => setErr(e.message || String(e)));

  useEffect(() => {
    load().catch((e: any) => setErr(e.message || String(e)));
  }, [token, days, start, end]);

  useEffect(() => {
    if (!data) return;
    const knownNode = (data.per_node || []).some((row) => row.node_id === nodeId);
    const knownOp = (data.per_operator || []).some((row) => row.operator === operatorName);
    const nextNode = nodeId && knownNode ? nodeId : undefined;
    const nextOp = operatorName && knownOp ? operatorName : undefined;
    if (nextNode !== (nodeId || undefined) || nextOp !== (operatorName || undefined)) {
      setScope({ node: nextNode, op: nextOp });
    }
  }, [data, nodeId, operatorName]);

  const nodes = data?.per_node || [];
  const selectedNode = nodes.find((row) => row.node_id === nodeId) || null;
  const selectedOp =
    (selectedNode
      ? selectedNode.per_operator.find((row) => row.operator === operatorName)
      : data?.per_operator.find((row) => row.operator === operatorName)) || null;
  const globalOp = data?.per_operator.find((row) => row.operator === operatorName) || null;

  const view = useMemo(() => {
    if (!data) return null;
    if (operatorName) {
      const source = selectedNode ? selectedOp : globalOp;
      const nodeCards = nodes.map((node) => {
        const row = node.per_operator.find((item) => item.operator === operatorName);
        return {
          ...node,
          totals: totalsFromOp(row),
          daily: row?.daily || [],
        };
      });
      return {
        title: operatorName,
        totals: totalsFromOp(source),
        daily: source?.daily || [],
        models: [] as ModelRow[],
        operators: [] as OpRow[],
        nodeCards,
        error: selectedNode?.error,
        missing: Boolean(selectedNode && operatorName && !selectedOp && !selectedNode.error),
        operatorId: source?.operator_id || globalOp?.operator_id || "",
        primary: "operator-nodes" as const,
      };
    }
    if (selectedNode) {
      return {
        title: selectedNode.name,
        totals: selectedNode.totals || EMPTY_TOTALS,
        daily: selectedNode.daily || [],
        models: selectedNode.models || [],
        operators: selectedNode.per_operator || [],
        nodeCards: [] as NodeRow[],
        error: selectedNode.error,
        missing: false,
        operatorId: "",
        primary: "operators" as const,
      };
    }
    return {
      title: "全部节点",
      totals: data.totals || EMPTY_TOTALS,
      daily: data.daily || [],
      models: data.models || [],
      operators: data.per_operator || [],
      nodeCards: nodes,
      error: "",
      missing: false,
      operatorId: "",
      primary: "nodes" as const,
    };
  }, [data, globalOp, nodes, operatorName, selectedNode, selectedOp]);

  const failedNodes = nodes.filter((row) => row.error);
  const maxOp = Math.max(1, ...(view?.operators || []).map((row) => row.total_tokens || 0));
  const maxNode = Math.max(1, ...(view?.nodeCards || []).map((row) => row.totals?.total_tokens || 0));
  const presetActive = (n: number) =>
    days === n && start === addDaysISO(todayISO(), -(n - 1)) && end === todayISO();
  const rangeKey = presetActive(1) ? "1" : presetActive(7) ? "7" : presetActive(30) ? "30" : presetActive(90) ? "90" : "custom";
  const pickRange = (key: string) => {
    const n = Number(key);
    setDays(n);
    setStart(addDaysISO(todayISO(), -(n - 1)));
    setEnd(todayISO());
  };

  const crumb =
    nodeId || operatorName ? (
      <span className="ins-crumb">
        <button type="button" onClick={() => setScope({})}>
          全部
        </button>
        {selectedNode && (
          <>
            <span className="sep">/</span>
            {operatorName ? (
              <button type="button" onClick={() => setScope({ node: selectedNode.node_id })}>
                {selectedNode.name}
              </button>
            ) : (
              <span>{selectedNode.name}</span>
            )}
          </>
        )}
        {operatorName && (
          <>
            <span className="sep">/</span>
            <span>{operatorName}</span>
          </>
        )}
      </span>
    ) : undefined;

  return (
    <>
      <PageHeader
        title={nodeId || operatorName ? view?.title || "用量" : "用量"}
        crumb={crumb}
        busy={loading && !!data}
        actions={
          <button
            type="button"
            className="icon-btn"
            title="刷新"
            onClick={retry}
          >
            <IconRefresh />
          </button>
        }
      />
      <PageBody>
        <div className="ins-bar">
          <Segmented
            value={rangeKey}
            onChange={pickRange}
            options={[
              { value: "1", label: "当天" },
              { value: "7", label: "近 7 天" },
              { value: "30", label: "近 30 天" },
              { value: "90", label: "近 90 天" },
            ]}
          />
          <label className="date-range">
            <input type="date" value={start} max={end} onChange={(e) => setStart(e.target.value)} />
            <span>至</span>
            <input type="date" value={end} min={start} max={todayISO()} onChange={(e) => setEnd(e.target.value)} />
          </label>
          {data && (
            <label className="ins-field">
              节点
              <select
                value={nodeId}
                onChange={(e) => {
                  const id = e.target.value;
                  const node = nodes.find((row) => row.node_id === id);
                  setScope({
                    node: id || undefined,
                    op: operatorName && (!node || node.per_operator.some((row) => row.operator === operatorName)) ? operatorName : undefined,
                  });
                }}
              >
                <option value="">全部节点 · {fmt(data.totals?.total_tokens || 0)}</option>
                {nodes.map((node) => (
                  <option key={node.node_id} value={node.node_id}>
                    {node.name} · {node.error ? "拉取失败" : fmt(node.totals?.total_tokens || 0)}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        {err && <ErrorBar onRetry={retry}>{err}</ErrorBar>}

        {!selectedNode && failedNodes.length > 0 && (
          <p className="resource-warning">
            已计入 {nodes.length - failedNodes.length}/{nodes.length} 个节点。失败：
            {failedNodes.map((row) => row.name).join("、")}。
          </p>
        )}

        {!data || !view ? (
          err ? null : <Card pad={false}><EmptyState loading /></Card>
        ) : view.error && view.primary === "operators" ? (
          <Card pad={false}><EmptyState>该节点用量不可用：{view.error}</EmptyState></Card>
        ) : view.missing ? (
          <Card pad={false}><EmptyState>该节点没有此账号用量</EmptyState></Card>
        ) : (
          <>
            <StatCards totals={view.totals} />
            <TrendCard data={data} daily={view.daily} />

            {view.primary === "nodes" && (
              <Card pad={false} className="grid ins-grid">
                <Title>节点对比</Title>
                {view.nodeCards.length ? (
                  <>
                    <div className={`gr th ${NODE_COLS}`}>
                      <span>节点</span>
                      <span>状态</span>
                      <span>Token</span>
                      <span>趋势</span>
                      <span className="r">费用</span>
                      <span className="r">turns</span>
                      <span className="r">账号</span>
                    </div>
                    {view.nodeCards.map((node) => (
                      <GridRow key={node.node_id} cols={NODE_COLS} onClick={() => setScope({ node: node.node_id })}>
                        <div className="name"><div className="t"><b>{node.name}</b></div></div>
                        <StatusDot tone={nodeStatusTone(node.status, node.error)}>
                          {node.error ? "失败" : nodeStatusLabel(node.status)}
                        </StatusDot>
                        {node.error ? (
                          <span className="c g-span-rest" title={node.error}>{node.error}</span>
                        ) : (
                          <>
                            <TokenMeter value={node.totals?.total_tokens || 0} max={maxNode} />
                            <MiniTrend daily={node.daily || []} granularity={data.granularity} />
                            <span className="c r num">{fmtCost(node.totals?.total_cost_usd || 0)}</span>
                            <span className="c r num">{node.totals?.turns || 0}</span>
                            <span className="c r num">{node.totals?.operators || 0}</span>
                          </>
                        )}
                      </GridRow>
                    ))}
                  </>
                ) : (
                  <EmptyState>尚未注册 Execution Node</EmptyState>
                )}
              </Card>
            )}

            {view.primary === "operator-nodes" && (
              <Card pad={false} className="grid ins-grid">
                <Title
                  right={
                    view.operatorId ? (
                      <span className="r">
                        <Link className="link" to={`/operators/${encodeURIComponent(view.operatorId)}`}>
                          打开账号
                        </Link>
                      </span>
                    ) : undefined
                  }
                >
                  节点拆分
                </Title>
                <div className={`gr th ${SPLIT_COLS}`}>
                  <span>节点</span>
                  <span>Token</span>
                  <span>趋势</span>
                  <span className="r">费用</span>
                  <span className="r">turns</span>
                </div>
                {view.nodeCards.map((node) => (
                  <GridRow key={node.node_id} cols={SPLIT_COLS} onClick={() => setScope({ node: node.node_id, op: operatorName })}>
                    <div className="name"><div className="t"><b>{node.name}</b></div></div>
                    {node.error ? (
                      <span className="c g-span-rest-2" title={node.error}>{node.error}</span>
                    ) : (
                      <>
                        <TokenMeter value={node.totals?.total_tokens || 0} max={maxNode} />
                        <MiniTrend daily={node.daily || []} granularity={data.granularity} />
                        <span className="c r num">{fmtCost(node.totals?.total_cost_usd || 0)}</span>
                        <span className="c r num">{node.totals?.turns || 0}</span>
                      </>
                    )}
                  </GridRow>
                ))}
              </Card>
            )}

            {view.primary === "operators" && (
              <>
                <OperatorList
                  title="账号消耗"
                  empty="该节点暂无账号用量"
                  cols={OP_NODE_COLS}
                  rows={view.operators}
                  max={maxOp}
                  showNodes={false}
                  onPick={(row) => setScope({ node: selectedNode?.node_id, op: row.operator })}
                />
                <ModelList models={view.models} />
              </>
            )}

            {view.primary === "nodes" && (
              <>
                <ModelList models={view.models} />
                <OperatorList
                  title="账号消耗"
                  empty="暂无账号用量"
                  cols={OP_ALL_COLS}
                  rows={view.operators}
                  max={maxOp}
                  showNodes
                  onPick={(row) => setScope({ op: row.operator })}
                />
              </>
            )}
          </>
        )}
      </PageBody>
    </>
  );
}

function OperatorList({
  title,
  empty,
  cols,
  rows,
  max,
  showNodes,
  onPick,
}: {
  title: string;
  empty: string;
  cols: string;
  rows: OpRow[];
  max: number;
  showNodes: boolean;
  onPick: (row: OpRow) => void;
}) {
  return (
    <Card pad={false} className="grid ins-grid">
      <Title>{title}</Title>
      {rows.length ? (
        <>
          <div className={`gr th ${cols}`}>
            <span>账号</span>
            <span>Token</span>
            <span className="r">费用</span>
            <span className="r">turns</span>
            {showNodes && <span className="r">节点数</span>}
          </div>
          {rows.map((row) => (
            <GridRow key={row.operator} cols={cols} onClick={() => onPick(row)}>
              <div className="name"><div className="t"><b>{row.operator}</b></div></div>
              <TokenMeter value={row.total_tokens} max={max} />
              <span className="c r num">{fmtCost(row.total_cost_usd)}</span>
              <span className="c r num">{row.turns || 0}</span>
              {showNodes && <span className="c r num">{row.node_count || 0}</span>}
            </GridRow>
          ))}
        </>
      ) : (
        <EmptyState>{empty}</EmptyState>
      )}
    </Card>
  );
}
