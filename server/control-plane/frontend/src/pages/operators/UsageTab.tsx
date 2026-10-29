import { useCallback, useEffect, useState } from "react";
import { getOperatorNodeUsage, type AdminData } from "../../api";
import { barLabelStep, Card, downloadCsv, EmptyState } from "../../components/ui";
import { IconDownload, IconRefresh } from "../../icons";
import { enumLabel } from "../../labels";
import { message } from "../operatorShared";
import { fmtTime, obj, pick, rowsOf, tokens } from "./data";
import type { DetailCtx } from "./types";

const usd = (v: unknown) => (v != null ? `$${Number(v).toFixed(4)}` : "-");

export default function UsageTab({ ctx }: { ctx: DetailCtx }) {
  const { token, operator } = ctx;
  const [days, setDays] = useState(30);
  const [usage, setUsage] = useState<AdminData>({});
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setUsage(await getOperatorNodeUsage(token, operator.id, days));
      setError("");
    } catch (e) {
      setError(`单账号用量不可用：${message(e)}`);
    } finally {
      setLoading(false);
    }
  }, [token, operator.id, days, ctx.rev]);
  useEffect(() => void load(), [load]);

  const totals = obj(pick(usage, "totals"));
  const daily = rowsOf(usage, "daily");
  const turns = rowsOf(usage, "recent_turns");
  const maxDay = Math.max(1, ...daily.map((d) => Number(d.total_tokens || 0)));
  const stats: Array<[string, string]> = [
    ["总 Token", tokens(totals.total_tokens)],
    ["input", tokens(totals.input_tokens)],
    ["output", tokens(totals.output_tokens)],
    ["缓存命中", tokens(totals.cache_read_tokens)],
    ["缓存写入", tokens(totals.cache_creation_tokens)],
    ["费用（美元）", `$${Number(totals.total_cost_usd || 0).toFixed(4)}`],
    ["turns", String(totals.turns || 0)],
    ["有用量记录", String(totals.turns_with_usage || 0)],
  ];

  const exportDaily = () =>
    downloadCsv(`usage-${operator.username}-${days}d`, ["日期", "total_tokens", "input", "output", "缓存命中", "缓存写入", "cost_usd", "turns"],
      daily.map((d) => [d.day || d.date, d.total_tokens, d.input_tokens, d.output_tokens, d.cache_read_tokens, d.cache_creation_tokens, d.total_cost_usd, d.turns]));
  const exportTurns = () =>
    downloadCsv(`turns-${operator.username}`, ["时间", "状态", "模型", "input", "output", "缓存命中", "缓存写入", "cost_usd"],
      turns.map((r) => [fmtTime(r.created_at), r.status, r.model, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_creation_tokens, r.total_cost_usd]));

  return (
    <div className="acc-pane">
      <div className="acc-toolbar">
        <label className="checkbox-inline">统计范围
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>近 7 天</option>
            <option value={30}>近 30 天</option>
            <option value={90}>近 90 天</option>
          </select>
        </label>
        <span className="acc-grow" />
        <button type="button" className="secondary sm" disabled={loading} onClick={() => void load()}><IconRefresh />刷新用量</button>
        <button type="button" className="secondary sm" disabled={!daily.length} onClick={exportDaily}><IconDownload />导出按日 CSV</button>
        <button type="button" className="secondary sm" disabled={!turns.length} onClick={exportTurns}><IconDownload />导出 turns CSV</button>
      </div>
      {error && <p className="resource-warning">{error}</p>}

      <Card pad={false}>
        <div className="stat-grid acc-stats">
          {stats.map(([label, value]) => (
            <div className="stat-cell" key={label}><div className="l">{label}</div><div className="v">{value}</div></div>
          ))}
        </div>
      </Card>

      <section>
        <h3 className="acc-sub">按日趋势</h3>
        <Card pad={false}>
          <div className="bars">
            {daily.map((item, index) => {
              const n = Number(item.total_tokens || 0);
              const day = String(item.day || item.date || index);
              return (
                <div className="bar-col" key={day} title={`${day}: ${tokens(n)} Token`}>
                  <div className="bar-plot"><div className="bar-fill" style={{ height: `${Math.max(Math.round((n / maxDay) * 100), n ? 2 : 0)}%` }} /></div>
                  <div className="bar-label">{index % barLabelStep(daily.length) === 0 && <span>{day.length >= 5 ? day.slice(5) : day}</span>}</div>
                </div>
              );
            })}
          </div>
          {!daily.length && <EmptyState>节点未返回日趋势</EmptyState>}
        </Card>
      </section>

      <section>
        <h3 className="acc-sub">最近 turns</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>时间</th><th>状态</th><th>模型</th><th>input</th><th>output</th><th>缓存命中</th><th>缓存写入</th><th>cost</th></tr></thead>
            <tbody>
              {turns.map((r, i) => (
                <tr key={String(r.id || i)}>
                  <td>{fmtTime(r.created_at)}</td><td>{enumLabel(r.status, "-")}</td><td className="mono">{r.model || "-"}</td>
                  <td>{r.input_tokens ?? "-"}</td><td>{r.output_tokens ?? "-"}</td><td>{r.cache_read_tokens ?? "-"}</td><td>{r.cache_creation_tokens ?? "-"}</td><td>{usd(r.total_cost_usd)}</td>
                </tr>
              ))}
              {!turns.length && <tr><td colSpan={8}><EmptyState>节点未返回 turn 记录</EmptyState></td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
