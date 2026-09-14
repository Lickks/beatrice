/**
 * 账号详情「诊断」页：把一个账号的排障证据收成一页。
 *
 * 一次故障的证据原本散在四处（三台容器的 docker logs + 每账号三个 daemon 日志 +
 * 客户端上报），要 SSH 上机器逐个翻。这里由控制面扇出取回：
 *  - 进程日志按 op=<用户名> 过滤，带统一 UTC 时间戳 → 与客户端上报合并成一条时间线；
 *  - daemon 日志（cc-mgr / codex / ssh-helper）是子进程自己写的、格式各异且没有时间戳，
 *    单独分栏展示——混进时间线只会假装有序；
 *  - 客户端上报按用户名列出，点编号跳到「客户端日志」页看正文。
 *
 * 时间线的跨源对齐靠 operator + 时间戳；要精确到「某一次发送」需要 session 关联键
 * 同时出现在两侧（服务端已在 RPC 入口注入 sess=）。
 */
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { getOperatorDiagnostics, type DiagnosticsDaemon, type DiagnosticsLine, type OperatorDiagnostics } from "../api";
import { useAuth } from "../auth";
import { IconRefresh } from "../icons";

type Window = "1h" | "24h" | "7d" | "all";

const WINDOWS: Array<{ id: Window; label: string; ms: number | null }> = [
  { id: "1h", label: "最近 1 小时", ms: 60 * 60 * 1000 },
  { id: "24h", label: "最近 24 小时", ms: 24 * 60 * 60 * 1000 },
  { id: "7d", label: "最近 7 天", ms: 7 * 24 * 60 * 60 * 1000 },
  { id: "all", label: "全部", ms: null },
];

function levelClass(level: string): string {
  const upper = level.toUpperCase();
  if (upper === "ERROR" || upper === "CRITICAL" || upper === "FATAL") return "danger";
  if (upper === "WARNING" || upper === "WARN") return "warn";
  return "neutral";
}

/** 时间线的一行：服务端日志或客户端上报，都归一到同一形状。 */
type TimelineRow = {
  key: string;
  tsMs: number;
  ts: string;
  level: string;
  channel: string;
  scope: string;
  session: string;
  msg: string;
};

function timeShort(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "-";
  return new Date(tsMs).toLocaleString("zh-CN", { hour12: false });
}

export default function OperatorDiagnosticsPanel({ userId, username }: { userId: string; username: string }) {
  const { token } = useAuth();
  const [win, setWin] = useState<Window>("24h");
  const [data, setData] = useState<OperatorDiagnostics | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!token || !userId) return;
    setBusy(true);
    setError("");
    try {
      const found = WINDOWS.find((item) => item.id === win);
      const sinceMs = found?.ms ? Date.now() - found.ms : undefined;
      setData(await getOperatorDiagnostics(token, userId, { since_ms: sinceMs, limit: 1000 }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [token, userId, win]);

  useEffect(() => { void load(); }, [load]);

  const diagnostics = data?.diagnostics || {};
  const nodeLog = (diagnostics.nodeLog || {}) as { lines?: DiagnosticsLine[]; matched?: number; truncated?: boolean };
  const daemons = (diagnostics.daemons || []) as DiagnosticsDaemon[];
  const uploads = data?.clientUploads || [];
  const errors = data?.errors || [];

  // 合并服务端日志与客户端上报，按时间倒序（先看最近发生的事）。
  const timeline: TimelineRow[] = [
    ...(nodeLog.lines || []).map((row, index) => ({
      key: `n${index}`,
      tsMs: row.tsMs,
      ts: row.ts,
      level: row.level,
      channel: String(diagnostics.node_name || "节点"),
      scope: row.session ? `${row.logger} · ${row.session}` : row.logger,
      session: row.session,
      msg: row.msg,
    })),
    ...uploads.map((row, index) => ({
      key: `c${index}`,
      tsMs: Number(row.receivedAt || 0),
      ts: row.receivedAt ? new Date(Number(row.receivedAt)).toISOString() : "",
      level: "CLIENT",
      channel: `客户端 ${row.uploadCode}`,
      scope: [row.platform, row.appVersion, row.reason].filter(Boolean).join(" · "),
      session: "",
      msg: `用户上报日志，编号 ${row.uploadCode}（${row.bytes} 字节）`,
    })),
  ].sort((a, b) => b.tsMs - a.tsMs);

  return <>
    <section className="panel">
      <h3>诊断</h3>
      <p className="muted">
        一次取齐这个账号的排障证据：归属节点（{String(diagnostics.node_name || data?.homeNodeId || "未分配")}）上
        按 <span className="mono">op={username}</span> 过滤的进程日志、三个 daemon 日志（cc-mgr / codex / ssh-helper），
        以及该账号的客户端上报。进程日志与客户端上报按 UTC 时间合并成一条时间线；daemon 日志单独列在下方。
      </p>
      <div className="row" style={{ marginTop: ".75rem" }}>
        <label>时间窗
          <select value={win} onChange={(e) => setWin(e.target.value as Window)} disabled={busy}>
            {WINDOWS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        <button className="secondary" onClick={() => void load()} disabled={busy}><IconRefresh />刷新</button>
        {busy && <span className="muted">加载中…</span>}
      </div>
      {error && <p className="resource-warning">{error}</p>}
      {errors.length > 0 && <p className="resource-warning">
        {errors.map((item) => `${item.scope === "client" ? "客户端上报" : "节点日志"}：${item.error}`).join("；")}
      </p>}
      {data?.found === false && <p className="muted">未找到账号 {username}。</p>}
    </section>

    <section className="panel">
      <h3>时间线{nodeLog.truncated ? `（匹配 ${nodeLog.matched} 条，仅显示最近若干条）` : ""}</h3>
      {timeline.length === 0
        ? <div className="empty">所选时间窗内没有服务端日志或客户端上报。</div>
        : <div className="table-wrap"><table>
            <thead><tr><th>时间</th><th>级别</th><th>来源</th><th>范围</th><th>内容</th></tr></thead>
            <tbody>{timeline.slice(0, 800).map((row) => <tr key={row.key}>
              <td className="mono" style={{ whiteSpace: "nowrap" }}>{timeShort(row.tsMs)}</td>
              <td><span className={`badge ${levelClass(row.level)}`}>{row.level}</span></td>
              <td>{row.channel}</td>
              <td className="mono muted">{row.scope || "-"}</td>
              <td className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{row.msg}</td>
            </tr>)}</tbody>
          </table></div>}
    </section>

    <section className="panel">
      <h3>daemon 日志</h3>
      <p className="muted">
        子进程自己写的日志，没有统一时间戳，只能看尾部。cc-mgr（Claude 桥）/ codex（Codex daemon）/ ssh-helper。
      </p>
      {daemons.length === 0
        ? <div className="empty">没有找到该账号的 daemon 日志（进程可能还没起过）。</div>
        : daemons.map((item) => <details key={item.name + item.path} style={{ marginTop: ".5rem" }}>
            <summary className="mono">{item.name} · {item.path}（{item.bytes} 字节）</summary>
            <pre className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 320, overflow: "auto" }}>{item.text || "（空）"}</pre>
          </details>)}
    </section>

    <section className="panel">
      <h3>客户端上报</h3>
      {uploads.length === 0
        ? <div className="empty">该账号没有客户端日志上报。可让用户在「设置 → 关于 → 上传日志」上报后口述编号。</div>
        : <div className="table-wrap"><table>
            <thead><tr><th>编号</th><th>时间</th><th>平台</th><th>版本</th><th>来源</th><th>节点</th></tr></thead>
            <tbody>{uploads.map((row) => <tr key={row.uploadCode}>
              <td className="mono"><Link className="link" to={`/client-logs?code=${encodeURIComponent(row.uploadCode)}`}>{row.uploadCode}</Link></td>
              <td>{row.receivedAt ? new Date(Number(row.receivedAt)).toLocaleString("zh-CN", { hour12: false }) : "-"}</td>
              <td>{row.platform || "-"}</td>
              <td>{row.appVersion || "-"}</td>
              <td>{row.reason || "-"}</td>
              <td>{row.node_name || row.node_id || "-"}</td>
            </tr>)}</tbody>
          </table></div>}
    </section>
  </>;
}
