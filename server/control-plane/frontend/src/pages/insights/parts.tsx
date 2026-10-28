// 概览和用量共用的小图件：日趋势柱、行内趋势线、Token 横条。
import { ReactNode } from "react";
import { barLabelStep, Card, EmptyState, Meter } from "../../components/ui";
import { fmt, fmtExact } from "./format";

export type DailyRow = {
  day: string;
  total_tokens: number;
  total_cost_usd?: number;
  turns?: number;
};

export function SecTitle({ children, sub, right }: { children: ReactNode; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="sec-t">
      {children}
      {sub && <span className="ins-sub">{sub}</span>}
      {right && <span className="r">{right}</span>}
    </div>
  );
}

/** 一行柱状趋势；hour 时标签显示「N时」。 */
export function TrendBars({ daily, granularity = "day" }: { daily: DailyRow[]; granularity?: "day" | "hour" }) {
  const max = Math.max(1, ...daily.map((r) => r.total_tokens || 0));
  const step = barLabelStep(daily.length);
  return (
    <div className="bars">
      {daily.map((row, i) => {
        const h = Math.round(((row.total_tokens || 0) / max) * 100);
        const cost = row.total_cost_usd !== undefined ? ` · $${Number(row.total_cost_usd).toFixed(4)}` : "";
        const turns = row.turns !== undefined ? ` · ${row.turns} turns` : "";
        return (
          <div className="bar-col" key={row.day} title={`${row.day}${granularity === "hour" ? "时" : ""}：${fmtExact(row.total_tokens || 0)} tokens${cost}${turns}`}>
            <div className="bar-plot">
              <div className="bar-fill" style={{ height: `${Math.max(h, row.total_tokens ? 2 : 0)}%` }} />
            </div>
            <div className="bar-label">{i % step === 0 && <span>{granularity === "hour" ? `${row.day.slice(11)}时` : row.day.slice(5)}</span>}</div>
          </div>
        );
      })}
    </div>
  );
}

export function TrendCard({
  title,
  sub,
  right,
  daily,
  granularity,
  loading,
  error,
}: {
  title: ReactNode;
  sub?: ReactNode;
  right?: ReactNode;
  daily: DailyRow[];
  granularity?: "day" | "hour";
  loading?: boolean;
  error?: string;
}) {
  return (
    <Card pad={false}>
      <SecTitle sub={sub} right={right}>
        {title}
      </SecTitle>
      {error ? (
        <EmptyState>读取失败：{error}</EmptyState>
      ) : loading ? (
        <EmptyState loading />
      ) : daily.length ? (
        <TrendBars daily={daily} granularity={granularity} />
      ) : (
        <EmptyState>暂无趋势</EmptyState>
      )}
    </Card>
  );
}

/** 行内灰阶细线趋势。 */
export function MiniTrend({ daily, granularity = "day" }: { daily: DailyRow[]; granularity?: "day" | "hour" }) {
  const max = Math.max(1, ...daily.map((r) => r.total_tokens || 0));
  const step = daily.length > 1 ? 100 / (daily.length - 1) : 0;
  const points = daily.map((r, i) => `${daily.length > 1 ? i * step : 50},${22 - ((r.total_tokens || 0) / max) * 20}`).join(" ");
  return (
    <svg className="ins-spark" viewBox="0 0 100 24" preserveAspectRatio="none" role="img" aria-label="趋势">
      {daily.length > 0 && <polyline points={points} />}
      {daily.map((r, i) => (
        <rect key={r.day} x={Math.max(0, (daily.length > 1 ? i * step : 50) - step / 2)} y="0" width={Math.max(step, 4)} height="24">
          <title>{`${r.day}${granularity === "hour" ? "时" : ""}：${fmtExact(r.total_tokens || 0)} tokens`}</title>
        </rect>
      ))}
    </svg>
  );
}

export function TokenMeter({ value, max }: { value: number; max: number }) {
  const pct = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  return (
    <span title={`${fmtExact(value)} tokens`} className="num">
      <Meter value={pct} label={fmt(value)} warnAt={101} badAt={101} />
    </span>
  );
}
