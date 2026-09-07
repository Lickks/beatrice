import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { IconRefresh } from "../icons";

/** 总 token 用中文量级：万 / 亿（不用 k/M），与账号详情用量页一致 */
function fmt(n: number) {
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
function fmtExact(n: number) {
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

function RankBar({
  label,
  sub,
  value,
  max,
  onClick,
}: {
  label: string;
  sub?: string;
  value: number;
  max: number;
  onClick?: () => void;
}) {
  const w = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  const body = (
    <div className="rank-row">
      <div className="rank-info">
        <div className="rank-label">{label}</div>
        {sub && <div className="rank-sub">{sub}</div>}
      </div>
      <div className="rank-track">
        <div className="rank-fill" style={{ width: `${w}%` }} />
      </div>
      <div className="rank-num" title={`${fmtExact(value)} tokens`}>
        {fmt(value)}
      </div>
    </div>
  );
  if (!onClick) return body;
  return (
    <button type="button" className="rank-link" onClick={onClick}>
      {body}
    </button>
  );
}

function todayISO() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

function addDaysISO(iso: string, n: number) {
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

function nodeStatusTone(status?: string, error?: string) {
  if (error) return "danger";
  if (status === "online") return "ok";
  if (status === "degraded") return "warn";
  return "neutral";
}

function MiniTrend({ daily, granularity }: { daily: DailyRow[]; granularity: "day" | "hour" }) {
  const max = Math.max(1, ...daily.map((row) => row.total_tokens || 0));
  return (
    <div className="op-mini">
      {daily.map((row) => (
        <div
          key={row.day}
          className="op-mini-bar"
          title={`${row.day}${granularity === "hour" ? "时" : ""}：${fmtExact(row.total_tokens || 0)} tokens`}
          style={{
            height: `${Math.max(row.total_tokens ? 12 : 2, Math.round(((row.total_tokens || 0) / max) * 100))}%`,
          }}
        />
      ))}
    </div>
  );
}

function TrendPanel({ data, daily }: { data: Overview; daily: DailyRow[] }) {
  const maxBar = Math.max(1, ...daily.map((row) => row.total_tokens || 0));
  return (
    <div className="panel">
      <h3>
        {data.granularity === "hour" ? "按小时趋势" : "按日趋势"}
        <span className="muted" style={{ fontWeight: 400, marginLeft: ".5rem", fontSize: "12px" }}>
          {data.granularity === "hour" ? `${data.start_date} 每小时` : `${data.start_date} 至 ${data.end_date}`}
        </span>
      </h3>
      {daily.length ? (
        <div className="usage-bars">
          {daily.map((row) => {
            const h = Math.round(((row.total_tokens || 0) / maxBar) * 100);
            return (
              <div
                className="usage-bar"
                key={row.day}
                title={`${row.day}：${fmtExact(row.total_tokens || 0)} tokens · $${Number(
                  row.total_cost_usd || 0,
                ).toFixed(4)} · ${row.turns || 0} turns`}
              >
                <div
                  className="usage-bar-fill"
                  style={{ height: `${Math.max(h, row.total_tokens ? 2 : 0)}%` }}
                />
                <div className="usage-bar-label">
                  {data.granularity === "hour" ? `${row.day.slice(11)}时` : row.day.slice(5)}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="empty">暂无趋势</div>
      )}
    </div>
  );
}

function KpiCards({ totals }: { totals: Totals }) {
  const turns = totals.turns || 0;
  const parts = [
    { key: "input", label: "input", value: totals.input_tokens || 0 },
    { key: "cache_read", label: "缓存命中", value: totals.cache_read_tokens || 0 },
    { key: "cache_creation", label: "缓存写入", value: totals.cache_creation_tokens || 0 },
    { key: "output", label: "output", value: totals.output_tokens || 0 },
  ];
  const sum = parts.reduce((acc, p) => acc + p.value, 0);
  return (
    <>
      <div className="kpi-hero">
        <div className="card">
          <div className="n">{fmtCost(totals.total_cost_usd || 0)}</div>
          <div className="l">cost (USD)</div>
        </div>
        <div className="card">
          <div className="n" title={fmtExact(totals.total_tokens || 0)}>
            {fmt(totals.total_tokens || 0)}
          </div>
          <div className="l">总 tokens</div>
        </div>
        <div className="card">
          <div className="n">{totals.operators || 0}</div>
          <div className="l">活跃账号</div>
        </div>
      </div>

      <div className="kpi-breakdown">
        <div className="kpi-bar">
          {parts.map((p, i) => (
            <div
              key={p.key}
              className={`kpi-seg kpi-seg-${i}`}
              style={{ width: sum > 0 ? `${(p.value / sum) * 100}%` : "0%" }}
              title={`${p.label} ${fmtExact(p.value)}`}
            />
          ))}
        </div>
        <div className="kpi-legend">
          {parts.map((p, i) => (
            <span key={p.key} className="kpi-legend-item" title={fmtExact(p.value)}>
              <i className={`kpi-seg-${i}`} />
              {p.label}
              <b>{fmt(p.value)}</b>
              <em>{sum > 0 ? `${((p.value / sum) * 100).toFixed(1)}%` : "—"}</em>
            </span>
          ))}
          <span className="kpi-legend-note">
            缓存命中率 {fmtCacheHitRate(totals)} · {turns} turns
            {turns > 0 ? ` · 平均 ${fmt((totals.total_tokens || 0) / turns)}/turn` : ""}
          </span>
        </div>
      </div>
    </>
  );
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

function ModelList({ models }: { models: ModelRow[] }) {
  const maxModel = Math.max(1, ...models.map((row) => row.total_tokens || 0));
  const engines = engineTotals(models);
  return (
    <div className="panel">
      <h3>模型消耗</h3>
      {models.length ? (
        <>
          <div className="kpi-legend">
            {engines.map((row) => (
              <span className="kpi-legend-item" key={row.engine}>
                {engineLabel(row.engine)}
                <b>{fmt(row.total_tokens)}</b>
                <em>{fmtCost(row.total_cost_usd)}</em>
              </span>
            ))}
          </div>
          <div className="rank-list">
            {models.map((row) => (
              <RankBar
                key={`${row.engine}:${row.model}`}
                label={row.model}
                sub={`${engineLabel(row.engine)} · ${fmtExact(row.total_tokens)} tokens · ${fmtCost(row.total_cost_usd)} · ${row.turns || 0} turns`}
                value={row.total_tokens}
                max={maxModel}
              />
            ))}
          </div>
        </>
      ) : (
        <div className="empty">暂无模型用量</div>
      )}
    </div>
  );
}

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
    const r = await rpc<Overview>(token, "admin_usage_overview", {
      days,
      start_date: start,
      end_date: end,
    });
    setData(r);
  };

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
        desc: selectedNode
          ? `${selectedNode.name} 上该账号的消耗。点节点可看它在其他机器上的历史。`
          : "该账号在各节点上的消耗。改派后旧节点历史仍留在原节点。",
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
        desc: selectedNode.error
          ? `该节点用量拉取失败：${selectedNode.error}`
          : "该节点在选定日期内的消耗。点账号可继续下钻。",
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
      desc: "平台用量。点节点或账号下钻；失败节点不计入合计。",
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
  const presetActive = (n: number) =>
    days === n && start === addDaysISO(todayISO(), -(n - 1)) && end === todayISO();

  return (
    <div>
      <div className="page-head">
        <div>
          <p className="page-crumb usage-crumb">
            {nodeId || operatorName ? (
              <button type="button" className="crumb-link" onClick={() => setScope({})}>
                全部
              </button>
            ) : (
              <span>全部</span>
            )}
            {selectedNode && (
              <>
                <span className="crumb-sep">/</span>
                {operatorName ? (
                  <button
                    type="button"
                    className="crumb-link"
                    onClick={() => setScope({ node: selectedNode.node_id })}
                  >
                    {selectedNode.name}
                  </button>
                ) : (
                  <span>{selectedNode.name}</span>
                )}
              </>
            )}
            {operatorName && (
              <>
                <span className="crumb-sep">/</span>
                <span>{operatorName}</span>
              </>
            )}
          </p>
          <h1 className="page-title">{view?.title || "用量"}</h1>
          <p className="page-desc">{view?.desc || "跨执行节点的 token 消耗。"}</p>
        </div>
        <div className="row" style={{ gap: ".6rem", flexWrap: "wrap" }}>
          <div className="range-presets">
            {[
              { label: "近 7 天", n: 7 },
              { label: "近 30 天", n: 30 },
              { label: "近 90 天", n: 90 },
            ].map((p) => (
              <button
                key={p.n}
                className={presetActive(p.n) ? "chip active" : "chip"}
                onClick={() => {
                  setDays(p.n);
                  setStart(addDaysISO(todayISO(), -(p.n - 1)));
                  setEnd(todayISO());
                }}
              >
                {p.label}
              </button>
            ))}
            <button
              className={start === end && end === todayISO() ? "chip active" : "chip"}
              onClick={() => {
                setDays(1);
                setStart(todayISO());
                setEnd(todayISO());
              }}
            >
              当天
            </button>
          </div>
          <label className="date-range">
            <input type="date" value={start} max={end} onChange={(e) => setStart(e.target.value)} />
            <span className="muted">至</span>
            <input type="date" value={end} min={start} max={todayISO()} onChange={(e) => setEnd(e.target.value)} />
          </label>
          <button
            className="secondary"
            onClick={() => load().catch((e: any) => setErr(e.message || String(e)))}
          >
            <IconRefresh />
            刷新
          </button>
        </div>
      </div>
      {err && <p className="err">{err}</p>}

      {data && (
        <div className="usage-scope-row">
          <button
            type="button"
            className={!selectedNode ? "usage-scope active" : "usage-scope"}
            onClick={() => setScope(operatorName ? { op: operatorName } : {})}
          >
            <span className="usage-scope-k">全部</span>
            <span className="usage-scope-n">{fmt(data.totals?.total_tokens || 0)}</span>
          </button>
          {nodes.map((node) => (
            <button
              type="button"
              key={node.node_id}
              className={[
                "usage-scope",
                nodeId === node.node_id ? "active" : "",
                node.error ? "warn" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              onClick={() =>
                setScope({
                  node: node.node_id,
                  op:
                    operatorName && node.per_operator.some((row) => row.operator === operatorName)
                      ? operatorName
                      : undefined,
                })
              }
            >
              <span className="usage-scope-k">{node.name}</span>
              <span className="usage-scope-n">
                {node.error ? "拉取失败" : fmt(node.totals?.total_tokens || 0)}
              </span>
            </button>
          ))}
        </div>
      )}

      {!selectedNode && failedNodes.length > 0 && (
        <p className="resource-warning">
          已计入 {nodes.length - failedNodes.length}/{nodes.length} 个节点。失败：
          {failedNodes.map((row) => row.name).join("、")}。
        </p>
      )}

      {!data || !view ? (
        <p className="muted" style={{ margin: "1.2rem 0" }}>
          加载用量…
        </p>
      ) : view.error && view.primary === "operators" ? (
        <div className="empty">该节点用量不可用：{view.error}</div>
      ) : view.missing ? (
        <div className="empty">该节点没有此账号用量</div>
      ) : (
        <>
          <KpiCards totals={view.totals} />
          <TrendPanel data={data} daily={view.daily} />

          {view.primary === "nodes" && (
            <div className="panel">
              <h3>节点对比</h3>
              {view.nodeCards.length ? (
                <div className="op-grid">
                  {view.nodeCards.map((node) => (
                    <button
                      type="button"
                      className="op-card"
                      key={node.node_id}
                      onClick={() => setScope({ node: node.node_id })}
                    >
                      <div className="op-head">
                        <span className="op-name">{node.name}</span>
                        <span className={`badge ${nodeStatusTone(node.status, node.error)}`}>
                          {node.error ? "失败" : nodeStatusLabel(node.status)}
                        </span>
                      </div>
                      <div className="op-nums">
                        <div className="n">{fmt(node.totals?.total_tokens || 0)}</div>
                        <div className="l">
                          {fmtCost(node.totals?.total_cost_usd || 0)} · {node.totals?.turns || 0} turns
                        </div>
                      </div>
                      {node.error ? (
                        <div className="op-foot muted">{node.error}</div>
                      ) : (
                        <>
                          <MiniTrend daily={node.daily || []} granularity={data.granularity} />
                          <div className="op-foot muted">{node.totals?.operators || 0} 个账号</div>
                        </>
                      )}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="empty">尚未注册 Execution Node</div>
              )}
            </div>
          )}

          {view.primary === "operator-nodes" && (
            <div className="panel">
              <h3>节点拆分</h3>
              <div className="op-grid">
                {view.nodeCards.map((node) => (
                  <button
                    type="button"
                    className="op-card"
                    key={node.node_id}
                    onClick={() => setScope({ node: node.node_id, op: operatorName })}
                  >
                    <div className="op-head">
                      <span className="op-name">{node.name}</span>
                      <span className="op-cost">{fmtCost(node.totals?.total_cost_usd || 0)}</span>
                    </div>
                    <div className="op-nums">
                      <div className="n">{fmt(node.totals?.total_tokens || 0)}</div>
                      <div className="l">{node.totals?.turns || 0} turns</div>
                    </div>
                    {node.error ? (
                      <div className="op-foot muted">{node.error}</div>
                    ) : (
                      <MiniTrend daily={node.daily || []} granularity={data.granularity} />
                    )}
                  </button>
                ))}
              </div>
              {view.operatorId && (
                <p className="muted">
                  <Link className="link" to={`/operators/${encodeURIComponent(view.operatorId)}`}>
                    打开账号
                  </Link>
                </p>
              )}
            </div>
          )}

          {view.primary === "operators" && (
            <div className="usage-split">
              <div className="panel">
                <h3>账号消耗</h3>
                {view.operators.length ? (
                  <div className="rank-list">
                    {view.operators.map((row) => (
                      <RankBar
                        key={row.operator}
                        label={row.operator}
                        sub={`${fmtExact(row.total_tokens)} tokens · ${fmtCost(row.total_cost_usd)} · ${row.turns || 0} turns`}
                        value={row.total_tokens}
                        max={maxOp}
                        onClick={() => setScope({ node: selectedNode?.node_id, op: row.operator })}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="empty">该节点暂无账号用量</div>
                )}
              </div>
              <ModelList models={view.models} />
            </div>
          )}

          {view.primary === "nodes" && (
            <div className="usage-split">
              <ModelList models={view.models} />
              <div className="panel">
                <h3>账号消耗</h3>
                {view.operators.length ? (
                  <div className="rank-list">
                    {view.operators.map((row) => (
                      <RankBar
                        key={row.operator}
                        label={row.operator}
                        sub={`${(row.node_count || 0) > 1 ? `${row.node_count} 个节点 · ` : ""}${fmtExact(row.total_tokens)} tokens · ${fmtCost(row.total_cost_usd)}`}
                        value={row.total_tokens}
                        max={maxOp}
                        onClick={() => setScope({ op: row.operator })}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="empty">暂无账号用量</div>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
