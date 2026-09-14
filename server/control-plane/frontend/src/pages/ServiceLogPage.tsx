/**
 * 服务日志页 —— 不按账号，按**日期**看某一天所有节点/进程的日志。
 *
 * 与「账号详情 → 诊断」的分工：那个从「某个人」出发，这个从「服务整体」出发。
 * 管理端本身打不开时用 SSH + `awbctl logs`，这一页是给「还打得开、但想知道服务怎么了」
 * 用的。日志按天归档，所以这一页的入口就是**选一个日期**。
 */
import { useCallback, useEffect, useState } from "react";

import { readServiceLog, type ServiceLogLine } from "../api";
import { useAuth } from "../auth";
import { IconRefresh } from "../icons";

const LEVELS = ["debug", "info", "warning", "error"] as const;

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function levelClass(level: string): string {
  const upper = level.toUpperCase();
  if (upper === "ERROR" || upper === "CRITICAL" || upper === "FATAL") return "danger";
  if (upper === "WARNING" || upper === "WARN") return "warn";
  return "neutral";
}

export default function ServiceLogPage() {
  const { token } = useAuth();
  const [date, setDate] = useState(todayUtc());
  const [minLevel, setMinLevel] = useState<(typeof LEVELS)[number]>("info");
  const [rows, setRows] = useState<ServiceLogLine[]>([]);
  const [errors, setErrors] = useState<{ node_id: string; error: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      const result = await readServiceLog(token, { date, min_level: minLevel, limit: 3000 });
      setRows(result.lines || []);
      setErrors(result.errors || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [token, date, minLevel]);

  useEffect(() => { void load(); }, [load]);

  // 后端按节点返回，合并后按时间倒序（最近的在最上面）。
  const sorted = [...rows].sort((a, b) => String(b.ts).localeCompare(String(a.ts)));

  return <>
    <div className="page-head">
      <div>
        <h1 className="page-title">服务日志</h1>
        <p className="page-desc">
          按天归档，选日期即可。含控制面与所有执行节点的进程日志；健康检查与心跳轮询不入库。
          看某个账号的日志请用「账号列表 → 账号详情 → 诊断」。
        </p>
      </div>
      <button className="secondary" onClick={() => void load()} disabled={busy}><IconRefresh />刷新</button>
    </div>

    <section className="panel">
      <div className="row">
        <label>日期（UTC）
          <input type="date" value={date} max={todayUtc()} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label>最低级别
          <select value={minLevel} onChange={(e) => setMinLevel(e.target.value as typeof minLevel)}>
            {LEVELS.map((lv) => <option key={lv} value={lv}>{lv.toUpperCase()}</option>)}
          </select>
        </label>
        {busy && <span className="muted">加载中…</span>}
        <span className="muted">共 {sorted.length} 行</span>
      </div>
      {error && <p className="err">{error}</p>}
      {errors.length > 0 && <p className="resource-warning">
        {errors.map((item) => `${item.node_id}：${item.error}`).join("；")}
      </p>}
    </section>

    <section className="panel">
      {sorted.length === 0
        ? <div className="empty">这一天没有符合级别的日志。检查日期，或把最低级别降到 DEBUG。</div>
        : <div className="table-wrap"><table>
            <thead><tr><th>时间</th><th>级别</th><th>节点</th><th>logger</th><th>账号</th><th>会话</th><th>内容</th></tr></thead>
            <tbody>{sorted.slice(0, 1000).map((row, i) => <tr key={`${row.node_id}-${row.ts}-${i}`}>
              <td className="mono" style={{ whiteSpace: "nowrap" }}>{row.ts}</td>
              <td><span className={`badge ${levelClass(row.level)}`}>{row.level}</span></td>
              <td>{row.node_name || row.node_id}</td>
              <td className="mono muted">{row.logger}</td>
              <td className="mono">{row.operator || "-"}</td>
              <td className="mono muted">{row.session || "-"}</td>
              <td className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{row.msg}</td>
            </tr>)}</tbody>
          </table></div>}
    </section>
  </>;
}
