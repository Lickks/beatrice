import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { IconRefresh } from "../icons";

type Tab = "global" | "perOp";

/** 总 token 用中文量级：万 / 亿（不用 k/M），与账号详情用量页一致 */
function fmt(n: number) {
  const v = Number(n) || 0;
  const abs = Math.abs(v);
  if (abs >= 100_000_000) {
    const s = (v / 100_000_000).toFixed(2).replace(/\.?0+$/, "");
    return `${s}亿`;
  }
  if (abs >= 10_000) {
    const s = (v / 10_000).toFixed(2).replace(/\.?0+$/, "");
    return `${s}万`;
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

type DailyRow = {
  day: string;
  total_tokens: number;
  total_cost_usd: number;
  turns: number;
};

type ModelRow = {
  model: string;
  total_tokens: number;
  total_cost_usd: number;
  turns: number;
};

type OpRow = {
  operator: string;
  total_tokens: number;
  total_cost_usd: number;
  turns: number;
  daily: Array<{ day: string; total_tokens: number }>;
};

type Overview = {
  days: number;
  start_date: string;
  end_date: string;
  granularity: "day" | "hour";
  totals: any;
  daily: DailyRow[];
  models: ModelRow[];
  per_operator: OpRow[];
};

/** 横向排行条：宽 = value/max，右侧数字，可整体可点击 */
function RankBar({
  label,
  sub,
  value,
  max,
  to,
  color,
}: {
  label: string;
  sub?: string;
  value: number;
  max: number;
  to?: string;
  color?: string;
}) {
  const w = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  const body = (
    <div className="rank-row">
      <div className="rank-info">
        <div className="rank-label">{label}</div>
        {sub && <div className="rank-sub">{sub}</div>}
      </div>
      <div className="rank-track">
        <div
          className="rank-fill"
          style={{
            width: `${w}%`,
            ...(color ? { background: color } : {}),
          }}
        />
      </div>
      <div className="rank-num" title={`${fmtExact(value)} tokens`}>
        {fmt(value)}
      </div>
    </div>
  );
  return to ? (
    <Link className="rank-link" to={to}>
      {body}
    </Link>
  ) : (
    body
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

export default function UsagePage() {
  const { token } = useAuth();
  const [tab, setTab] = useState<Tab>("global");
  const [days, setDays] = useState(30);
  const [start, setStart] = useState(() => addDaysISO(todayISO(), -29));
  const [end, setEnd] = useState(todayISO);
  const [data, setData] = useState<Overview | null>(null);
  const [err, setErr] = useState("");

  const load = async () => {
    if (!token) return;
    if (start && end && start > end) {
      setErr("开始日期不能晚于结束日期");
      return;
    }
    setErr("");
    const r = await rpc(token, "admin_usage_overview", { days, start_date: start, end_date: end });
    setData(r);
  };

  useEffect(() => {
    load().catch((e: any) => setErr(e.message || String(e)));
  }, [token, days, start, end]);

  const t = data?.totals || {};
  const daily: DailyRow[] = data?.daily || [];
  const models: ModelRow[] = data?.models || [];
  const ops: OpRow[] = data?.per_operator || [];
  const maxBar = Math.max(1, ...daily.map((d) => d.total_tokens || 0));
  const maxModel = Math.max(1, ...models.map((m) => m.total_tokens || 0));
  const maxOp = Math.max(1, ...ops.map((o) => o.total_tokens || 0));

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">用量</h1>
          <p className="page-desc">全局与个人 token 消耗、费用与模型分布。</p>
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
                className={days === p.n && start === addDaysISO(todayISO(), -(p.n - 1)) && end === todayISO() ? "chip active" : "chip"}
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

      <div className="tabs" style={{ marginTop: "0.6rem" }}>
        <button className={`tab ${tab === "global" ? "active" : ""}`} onClick={() => setTab("global")}>
          全局
        </button>
        <button className={`tab ${tab === "perOp" ? "active" : ""}`} onClick={() => setTab("perOp")}>
          按账号
        </button>
      </div>

      {!data ? (
        <p className="muted" style={{ margin: "1.2rem 0" }}>
          加载用量…
        </p>
      ) : tab === "global" ? (
        <>
          <div className="cards">
            <div className="card">
              <div className="n">{fmt(t.total_tokens || 0)}</div>
              <div className="l">总 tokens</div>
            </div>
            <div className="card">
              <div className="n">{fmt(t.input_tokens || 0)}</div>
              <div className="l">input</div>
            </div>
            <div className="card">
              <div className="n">{fmt(t.output_tokens || 0)}</div>
              <div className="l">output</div>
            </div>
            <div className="card">
              <div className="n">{fmtCost(t.total_cost_usd)}</div>
              <div className="l">cost (USD)</div>
            </div>
            <div className="card">
              <div className="n">{t.turns || 0}</div>
              <div className="l">turns</div>
            </div>
            <div className="card">
              <div className="n">{t.operators || 0}</div>
              <div className="l">活跃账号</div>
            </div>
          </div>

          <div className="panel">
            <h3>
              {data.granularity === "hour" ? "按小时趋势" : "按日趋势"}
              <span className="muted" style={{ fontWeight: 400, marginLeft: ".5rem", fontSize: "12px" }}>
                {data.granularity === "hour"
                  ? `${data.start_date} 每小时`
                  : `近 ${data.days} 天`}
              </span>
            </h3>
            <div className="usage-bars">
              {daily.map((d) => {
                const h = Math.round(((d.total_tokens || 0) / maxBar) * 100);
                return (
                  <div
                    className="usage-bar"
                    key={d.day}
                    title={`${d.day}：${fmtExact(d.total_tokens || 0)} tokens · $${Number(
                      d.total_cost_usd || 0
                    ).toFixed(4)} · ${d.turns || 0} turns`}
                  >
                    <div
                      className="usage-bar-fill"
                      style={{ height: `${Math.max(h, d.total_tokens ? 2 : 0)}%` }}
                    />
                    <div className="usage-bar-label">
                      {data.granularity === "hour" ? `${d.day.slice(11)}时` : d.day.slice(5)}
                    </div>
                  </div>
                );
              })}
            </div>
            {!(t.turns_with_usage > 0) && (
              <p className="muted" style={{ marginTop: ".6rem" }}>
                尚无模型用量落库。真 Claude CLI turn 结束后会写入；demo 引擎通常为 0。
              </p>
            )}
          </div>

          <div className="panel">
            <h3>模型消耗</h3>
            {models.length ? (
              <div className="rank-list">
                {models.map((m) => (
                  <RankBar
                    key={m.model}
                    label={m.model}
                    sub={`${fmtExact(m.total_tokens)} tokens · ${fmtCost(m.total_cost_usd)} · ${m.turns || 0} turns`}
                    value={m.total_tokens}
                    max={maxModel}
                  />
                ))}
              </div>
            ) : (
              <div className="empty">暂无模型用量</div>
            )}
          </div>

          <div className="panel">
            <h3>账号消耗排行</h3>
            {ops.length ? (
              <div className="rank-list">
                {ops.map((o) => (
                  <RankBar
                    key={o.operator}
                    label={o.operator}
                    sub={`${fmtExact(o.total_tokens)} tokens · ${fmtCost(o.total_cost_usd)} · ${o.turns || 0} turns`}
                    value={o.total_tokens}
                    max={maxOp}
                    to={`/operators/${encodeURIComponent(o.operator)}`}
                  />
                ))}
              </div>
            ) : (
              <div className="empty">暂无账号用量</div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="cards">
            <div className="card">
              <div className="n">{ops.length}</div>
              <div className="l">有消耗账号</div>
            </div>
            <div className="card">
              <div className="n">{fmt(t.total_tokens || 0)}</div>
              <div className="l">合计 tokens</div>
            </div>
            <div className="card">
              <div className="n">{fmtCost(t.total_cost_usd)}</div>
              <div className="l">合计 cost</div>
            </div>
          </div>

          {ops.length ? (
            <div className="op-grid">
              {ops.map((o) => {
                const m = Math.max(1, ...o.daily.map((d) => d.total_tokens || 0));
                return (
                  <Link className="op-card" key={o.operator} to={`/operators/${encodeURIComponent(o.operator)}`}>
                    <div className="op-head">
                      <span className="op-name">{o.operator}</span>
                      <span className="op-cost">{fmtCost(o.total_cost_usd)}</span>
                    </div>
                    <div className="op-nums">
                      <div className="n">{fmt(o.total_tokens)}</div>
                      <div className="l">
                        tokens · {o.turns || 0} turns
                      </div>
                    </div>
                    <div className="op-mini">
                      {o.daily.map((d) => (
                        <div
                          key={d.day}
                          className="op-mini-bar"
                          title={`${d.day}${data.granularity === "hour" ? "时" : ""}：${fmtExact(d.total_tokens || 0)} tokens`}
                          style={{
                            height: `${Math.max(d.total_tokens ? 12 : 2, Math.round(((d.total_tokens || 0) / m) * 100))}%`,
                          }}
                        />
                      ))}
                    </div>
                    <div className="op-foot muted">查看详情 →</div>
                  </Link>
                );
              })}
            </div>
          ) : (
            <div className="empty">暂无账号用量</div>
          )}
        </>
      )}
    </div>
  );
}
