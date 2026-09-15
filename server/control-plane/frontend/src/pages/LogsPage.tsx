/**
 * 日志页 —— **唯一的日志入口**。
 *
 * 一个查询条（范围 + 日期 + 级别 + 上传编号），下面一张时间线，不必在几个页面之间跳。
 * 范围决定从哪取数：
 *  - **全部**（不选账号）→ `admin_service_log_read`：某一天控制面与所有节点的进程日志。
 *  - **某个账号** → `admin_operator_node_diagnostics`：该账号的进程日志（按 `op=` 过滤）
 *    + 客户端上报，按时间合并；daemon 日志（cc-mgr / codex / ssh-helper）单独分栏——
 *    它们是子进程自己写的、没有统一时间戳，混进时间线只会假装有序。
 *
 * 时间窗以「日期」为准（日志按天归档，按天查最自然）：选了日期就传当天的 [00:00, 次日)
 * UTC 区间。客户端上报的「按编号」是另一个维度，填了编号就地弹正文。
 */
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";

import {
  getOperatorDiagnostics,
  listClientLogs,
  listOperators,
  readClientLog,
  readServiceLog,
  type ClientLogDetail,
  type ClientLogUpload,
  type ControlPlaneOperator,
  type DiagnosticsDaemon,
  type ServiceLogLine,
} from "../api";
import { useAuth } from "../auth";
import Modal from "../components/Modal";
import { IconDownload, IconRefresh } from "../icons";

const LEVELS = ["debug", "info", "warning", "error"] as const;
type Level = (typeof LEVELS)[number];

const REASON_LABELS: Record<string, string> = {
  manual: "用户手动上传",
  "crash-immediate": "崩溃即时",
  "crash-backfill": "崩溃补传",
};

/** 查询条里的一行时间线（服务端日志 / 客户端上报 / 客户端正文都归一到它）。 */
type Row = {
  key: string;
  tsMs: number;
  level: string;
  channel: string;
  scope: string;
  msg: string;
};

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** 某 UTC 日的 [起点, 次日) 毫秒区间。 */
function dayWindow(date: string): { since: number; until: number } {
  const start = Date.parse(`${date}T00:00:00Z`);
  return { since: start, until: start + 86_400_000 };
}

function levelClass(level: string): string {
  const upper = level.toUpperCase();
  if (upper === "ERROR" || upper === "CRITICAL" || upper === "FATAL" || upper === "CLIENT") return "danger";
  if (upper === "WARNING" || upper === "WARN") return "warn";
  return "neutral";
}

function bytes(value: unknown): string {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return "不可用";
  const units = ["B", "KB", "MB", "GB"];
  let size = Math.max(0, parsed);
  let unit = 0;
  while (size >= 1024 && unit < 3) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit > 1 && size < 10 ? 1 : 0)} ${units[unit]}`;
}

function reasonLabel(value: unknown): string {
  const raw = String(value || "");
  return REASON_LABELS[raw] || raw || "不可用";
}

function environment(row: Partial<ClientLogUpload>): string {
  return (
    [row.appVersion && `v${row.appVersion}`, row.platform, row.arch, row.osVersion]
      .filter(Boolean)
      .join(" · ") || "不可用"
  );
}

export default function LogsPage() {
  const { token } = useAuth();
  // 账号详情的「查看日志」用 ?operator=<用户名> 预选范围；URL 是唯一入口，页面无 props。
  const [params, setParams] = useSearchParams();
  const [scope, setScope] = useState(params.get("operator") || "");
  const [date, setDate] = useState(todayUtc());
  const [minLevel, setMinLevel] = useState<Level>("info");
  const [code, setCode] = useState("");
  const [operators, setOperators] = useState<ControlPlaneOperator[]>([]);

  const [rows, setRows] = useState<Row[]>([]);
  const [uploads, setUploads] = useState<ClientLogUpload[]>([]);
  const [daemons, setDaemons] = useState<DiagnosticsDaemon[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<ClientLogDetail | null>(null);

  // URL 变化（如从账号详情跳来）时同步范围，并把它写回地址栏以便分享/刷新。
  const urlOperator = params.get("operator") || "";
  useEffect(() => { setScope(urlOperator); }, [urlOperator]);

  const changeScope = (next: string) => {
    setScope(next);
    const updated = new URLSearchParams(params);
    if (next) updated.set("operator", next);
    else updated.delete("operator");
    setParams(updated, { replace: true });
  };

  useEffect(() => {
    if (!token) return;
    void listOperators(token).then(setOperators).catch(() => setOperators([]));
  }, [token]);

  const { since, until } = useMemo(() => dayWindow(date), [date]);

  const load = useCallback(async () => {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      if (!scope) {
        // 全部：服务日志（不按账号）。
        const result = await readServiceLog(token, {
          date,
          min_level: minLevel,
          limit: 3000,
        });
        setRows(
          (result.lines || []).map((line: ServiceLogLine, i) => ({
            key: `${line.node_id}-${line.ts}-${i}`,
            tsMs: Date.parse(line.ts),
            level: line.level,
            channel: line.node_name || line.node_id,
            scope: [line.logger, line.operator && `op=${line.operator}`, line.session && `sess=${line.session}`]
              .filter(Boolean)
              .join(" · "),
            msg: line.msg,
          }))
        );
        setUploads([]);
        setDaemons([]);
        setErrors((result.errors || []).map((e) => `${e.node_id}：${e.error}`));
      } else {
        // 某个账号：诊断聚合（进程日志 + 客户端上报 + daemon）。
        const found = operators.find((op) => op.username === scope);
        if (!found) throw new Error(`未找到账号 ${scope}`);
        const result = await getOperatorDiagnostics(token, found.id, {
          since_ms: since,
          until_ms: until,
          limit: 3000,
        });
        const nodeLog = (result.diagnostics?.nodeLog || {}) as {
          lines?: { ts: string; tsMs: number; level: string; logger: string; session: string; msg: string }[];
        };
        const nodeName = String(result.diagnostics?.node_name || result.homeNodeId || "节点");
        const uploads = result.clientUploads || [];
        setRows([
          ...(nodeLog.lines || []).map((line, i) => ({
            key: `n-${i}`,
            tsMs: line.tsMs,
            level: line.level,
            channel: nodeName,
            scope: [line.logger, line.session && `sess=${line.session}`].filter(Boolean).join(" · "),
            msg: line.msg,
          })),
          ...uploads.map((row, i) => ({
            key: `c-${i}`,
            tsMs: Number(row.receivedAt || 0),
            level: "CLIENT",
            channel: `客户端 ${row.uploadCode}`,
            scope: [row.platform, row.appVersion && `v${row.appVersion}`, reasonLabel(row.reason)]
              .filter(Boolean)
              .join(" · "),
            msg: `客户端上传日志，编号 ${row.uploadCode}（${bytes(row.bytes)}）`,
          })),
        ]);
        setUploads(uploads);
        setDaemons((result.diagnostics?.daemons || []) as DiagnosticsDaemon[]);
        setErrors((result.errors || []).map((e) =>
          e.scope === "client" ? `客户端上报：${e.error}` : `节点日志：${e.error}`
        ));
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }, [token, scope, date, minLevel, since, until, operators]);

  useEffect(() => { void load(); }, [load]);

  // 「按编号」是独立维度：填了编号就直接找那一次上报，不受范围/日期限制。
  const searchByCode = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (!token || !code.trim()) return;
    setBusy(true);
    setError("");
    try {
      const result = await listClientLogs(token, { code: code.trim(), operator: scope || undefined });
      setUploads(result.uploads || []);
      setErrors((result.errors || []).map((e) => `${e.node_id}：${e.error}`));
      if (result.uploads?.length === 1) {
        const row = result.uploads[0];
        setDetail(await readClientLog(token, { node_id: row.node_id, day: row.day, code: row.uploadCode }));
      } else if (!result.uploads?.length) {
        setError("没有找到这个编号的上报记录。");
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }, [token, code, scope]);

  const openUpload = async (row: ClientLogUpload) => {
    if (!token) return;
    try {
      setDetail(await readClientLog(token, { node_id: row.node_id, day: row.day, code: row.uploadCode }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const download = (item: ClientLogDetail) => {
    const url = URL.createObjectURL(new Blob([item.text], { type: "application/x-ndjson;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `beatrice-${item.uploadCode}-${item.day}.jsonl`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const sorted = [...rows].sort((a, b) => b.tsMs - a.tsMs);

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">日志</h1>
          <p className="page-desc">
            按<strong>日期</strong>看某一天的日志。范围选「全部」是控制面与所有节点的整体日志；
            选某个<strong>账号</strong>则收拢到该账号（进程日志 + 客户端上报合并，daemon 日志另列）。
            日志按天归档，保留 30 天；健康检查与心跳轮询不入库。
          </p>
        </div>
        <button className="icon-btn" disabled={busy} onClick={() => void load()} title="刷新" type="button">
          <IconRefresh />
        </button>
      </div>

      <form className="row" onSubmit={(e) => void searchByCode(e)} style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}>
        <label style={{ flex: "0 1 220px" }}>范围
          <select value={scope} onChange={(e) => changeScope(e.target.value)}>
            <option value="">全部（服务日志）</option>
            {operators.map((op) => (
              <option key={op.id} value={op.username}>{op.username}</option>
            ))}
          </select>
        </label>
        <label style={{ flex: "0 1 180px" }}>日期（UTC）
          <input type="date" value={date} max={todayUtc()} onChange={(e) => setDate(e.target.value)} />
        </label>
        {!scope && <label style={{ flex: "0 1 140px" }}>最低级别
          <select value={minLevel} onChange={(e) => setMinLevel(e.target.value as Level)}>
            {LEVELS.map((lv) => <option key={lv} value={lv}>{lv.toUpperCase()}</option>)}
          </select>
        </label>}
        <label style={{ flex: "1 1 240px" }}>上传编号
          <input
            placeholder="客户端上报编号（如 AB23-CD45，填了就直接找）"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </label>
        <button className="btn" disabled={busy} type="submit">查编号</button>
      </form>

      {error && <p className="err">{error}</p>}
      {errors.map((item) => <p className="resource-warning" key={item}>{item}</p>)}
      <p className="muted">
        {busy ? "加载中…" : `${sorted.length} 行服务端日志`}
        {scope ? ` · daemon ${daemons.length} 份 · 客户端上报 ${uploads.length} 条` : ""}
      </p>

      <section className="panel">
        {sorted.length === 0
          ? <div className="empty">
              {busy ? "加载中…" : "没有符合条件的时间线记录。换一天，或把级别降到 DEBUG（范围=全部时）。"}
            </div>
          : <div className="table-wrap"><table>
              <thead><tr><th>时间</th><th>级别</th><th>来源</th><th>范围</th><th>内容</th></tr></thead>
              <tbody>{sorted.slice(0, 1000).map((row) => <tr key={row.key}>
                <td className="mono" style={{ whiteSpace: "nowrap" }}>
                  {Number.isFinite(row.tsMs) && row.tsMs > 0
                    ? new Date(row.tsMs).toLocaleString("zh-CN", { hour12: false })
                    : "-"}
                </td>
                <td><span className={`badge ${levelClass(row.level)}`}>{row.level}</span></td>
                <td>{row.channel}</td>
                <td className="mono muted">{row.scope || "-"}</td>
                <td className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{row.msg}</td>
              </tr>)}</tbody>
            </table></div>}
      </section>

      {scope && daemons.length > 0 && <section className="panel">
        <h3>daemon 日志</h3>
        <p className="muted">子进程自己写的，没有统一时间戳，只能看尾部。cc-mgr（Claude 桥）/ codex（Codex daemon）/ ssh-helper。</p>
        {daemons.map((item) => <details key={item.name + item.path} style={{ marginTop: ".5rem" }}>
          <summary className="mono">{item.name} · {item.path}（{bytes(item.bytes)}）</summary>
          <pre className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 320, overflow: "auto" }}>
            {item.text || "（空）"}
          </pre>
        </details>)}
      </section>}

      {scope && <section className="panel">
        <h3>客户端上报</h3>
        {uploads.length === 0
          ? <div className="empty">该账号没有客户端上报。可让用户在「设置 → 关于 → 上传日志」上报后口述编号。</div>
          : <div className="table-wrap"><table>
              <thead><tr><th>编号</th><th>时间</th><th>平台</th><th>版本</th><th>原因</th><th>节点</th><th /></tr></thead>
              <tbody>{uploads.map((row) => <tr key={`${row.node_id}/${row.day}/${row.uploadCode}`}>
                <td className="mono"><strong>{row.uploadCode}</strong></td>
                <td>{row.receivedAt ? new Date(Number(row.receivedAt)).toLocaleString("zh-CN", { hour12: false }) : "-"}</td>
                <td>{row.platform || "-"}</td>
                <td>{row.appVersion || "-"}</td>
                <td>{reasonLabel(row.reason)}</td>
                <td>{row.node_name || row.node_id}</td>
                <td><button className="btn sm secondary" onClick={() => void openUpload(row)} type="button">查看</button></td>
              </tr>)}</tbody>
            </table></div>}
      </section>}

      {detail && <Modal
        open
        onClose={() => setDetail(null)}
        title={`日志 ${detail.uploadCode}`}
        footer={<>
          <button className="btn secondary" onClick={() => setDetail(null)} type="button">关闭</button>
          <button className="btn" onClick={() => download(detail)} type="button"><IconDownload />下载</button>
        </>}
      >
        <div className="muted" style={{ marginBottom: 8 }}>
          {[detail.meta.operator, detail.day, reasonLabel(detail.meta.reason), environment(detail.meta), bytes(detail.bytes)]
            .filter(Boolean)
            .join(" · ")}
        </div>
        {detail.truncated && <div className="err">正文过大，只显示了前一部分。</div>}
        <pre style={{ maxHeight: "60vh", overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 12 }}>
          {detail.text}
        </pre>
      </Modal>}
    </div>
  );
}
