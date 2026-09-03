import { useEffect, useState } from "react";
import { rpc } from "../api";

type Props = { token: string; operator: string };

/** 总 token 用中文量级：万 / 亿（不用 k/M） */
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
  // 不足 1 万也统一落到「万」，避免卡片上出现纯数字或 k
  const s = (v / 10_000).toFixed(2).replace(/\.?0+$/, "");
  return `${s}万`;
}

export default function UsagePanel({ token, operator }: Props) {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await rpc(token, "admin_operator_usage", { operator, days });
        if (!cancelled) setData(r);
      } catch (e: any) {
        if (!cancelled) setErr(e.message || String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, operator, days]);

  if (err) return <p className="err">{err}</p>;
  if (!data) return <p className="muted">加载用量…</p>;

  const t = data.totals || {};
  const daily: any[] = data.daily || [];
  const maxBar = Math.max(1, ...daily.map((d) => d.total_tokens || 0));

  return (
    <div>
      <div className="row" style={{ marginBottom: "0.75rem" }}>
        <span className="muted">
          归属：Operator <b>{operator}</b>（按账号登录鉴权，不是电脑用户名）
        </span>
        <label>
          天数
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>近 7 天</option>
            <option value={30}>近 30 天</option>
            <option value={90}>近 90 天</option>
          </select>
        </label>
      </div>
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
          <div className="n">{fmt(t.cache_read_tokens || 0)}</div>
          <div className="l">缓存命中</div>
        </div>
        <div className="card">
          <div className="n">{fmt(t.cache_creation_tokens || 0)}</div>
          <div className="l">缓存写入</div>
        </div>
        <div className="card">
          <div className="n">${Number(t.total_cost_usd || 0).toFixed(4)}</div>
          <div className="l">cost (USD)</div>
        </div>
        <div className="card">
          <div className="n">{t.turns || 0}</div>
          <div className="l">turns</div>
        </div>
        <div className="card">
          <div className="n">{t.turns_with_usage || 0}</div>
          <div className="l">有用量记录</div>
        </div>
      </div>

      <h3 style={{ fontSize: "14px", color: "var(--text-strong)", margin: "1.2rem 0 .6rem" }}>
        按日趋势
      </h3>
      <div className="usage-bars">
        {daily.map((d) => {
          const h = Math.round(((d.total_tokens || 0) / maxBar) * 100);
          return (
            <div className="usage-bar" key={d.day} title={`${d.day}: ${fmt(d.total_tokens || 0)} tokens`}>
              <div className="usage-bar-fill" style={{ height: `${Math.max(h, d.total_tokens ? 2 : 0)}%` }} />
              <div className="usage-bar-label">{d.day.slice(5)}</div>
            </div>
          );
        })}
      </div>
      {!(t.turns_with_usage > 0) && (
        <p className="muted">
          尚无模型用量落库。真 Claude CLI turn 结束后会写入；demo 引擎通常为 0。
        </p>
      )}

      <h3 style={{ fontSize: "14px", color: "var(--text-strong)", margin: "1.2rem 0 .6rem" }}>
        最近 turns
      </h3>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>时间</th>
              <th>状态</th>
              <th>模型</th>
              <th>input</th>
              <th>output</th>
              <th>缓存命中</th>
              <th>缓存写入</th>
              <th>cost</th>
            </tr>
          </thead>
          <tbody>
            {(data.recent_turns || []).map((r: any) => (
              <tr key={r.id}>
                <td className="muted">{r.created_at}</td>
                <td>{r.status}</td>
                <td className="mono">{r.model || "—"}</td>
                <td>{r.input_tokens ?? "—"}</td>
                <td>{r.output_tokens ?? "—"}</td>
                <td>{r.cache_read_tokens ?? "—"}</td>
                <td>{r.cache_creation_tokens ?? "—"}</td>
                <td>{r.total_cost_usd != null ? `$${Number(r.total_cost_usd).toFixed(4)}` : "—"}</td>
              </tr>
            ))}
            {!(data.recent_turns || []).length && (
              <tr>
                <td colSpan={8}>
                  <div className="empty">暂无 turn 记录</div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
