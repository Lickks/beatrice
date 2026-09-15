/**
 * 日志页 —— **唯一的日志入口**，单位是**日志文件**。
 *
 * 不是「把每一条日志行铺一屏」——那是把过滤工作丢给人。这里先给你**这一天有哪些文件**
 * （文件名、来源节点、大小、时间），点开看某一个文件的正文，或整天下载。
 *
 * 范围两种：
 *  - **全部**（不选账号）→ 控制面与各节点这一天的进程日志文件（`<role>-<日期>.log`）。
 *  - **某个账号** → 该账号这一天的 daemon 日志文件（cc-mgr / codex / ssh-helper）与
 *    客户端上报正文文件。
 *
 * 日期是唯一的时间维度（日志按天归档）。「下载这一天」把清单里的原始文件打成一个 zip。
 */
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";

import {
  listClientLogs,
  listLogFiles,
  listOperators,
  readClientLog,
  readLogFile,
  type ClientLogDetail,
  type ClientLogUpload,
  type ControlPlaneOperator,
  type LogFileEntry,
} from "../api";
import { useAuth } from "../auth";
import Modal from "../components/Modal";
import { IconDownload, IconRefresh } from "../icons";

const REASON_LABELS: Record<string, string> = {
  manual: "用户手动上传",
  "crash-immediate": "崩溃即时",
  "crash-backfill": "崩溃补传",
};

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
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

function time(ms: unknown): string {
  const parsed = Number(ms);
  if (!Number.isFinite(parsed) || parsed <= 0) return "-";
  return new Date(parsed).toLocaleString("zh-CN", { hour12: false });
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

/** 打开中的文件（正文就地弹窗）。 */
type OpenedFile = { name: string; group: string; text: string; bytes: number; truncated: boolean };

export default function LogsPage() {
  const { token } = useAuth();
  // 账号详情的「查看日志」用 ?operator=<用户名> 预选范围；URL 是唯一入口，页面无 props。
  const [params, setParams] = useSearchParams();
  const [scope, setScope] = useState(params.get("operator") || "");
  const [date, setDate] = useState(todayUtc());
  const [operators, setOperators] = useState<ControlPlaneOperator[]>([]);

  const [files, setFiles] = useState<LogFileEntry[]>([]);
  const [clientRows, setClientRows] = useState<ClientLogUpload[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [opened, setOpened] = useState<OpenedFile | null>(null);
  const [detail, setDetail] = useState<ClientLogDetail | null>(null);
  const [code, setCode] = useState("");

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

  const load = useCallback(async () => {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      const result = await listLogFiles(token, { date, operator: scope || undefined });
      setFiles(result.files || []);
      setErrors((result.errors || []).map((e) => `${e.node_id}：${e.error}`));
      // 账号范围额外拉一条客户端上报摘要，给人「这天有没有上报」的判断依据。
      if (scope) {
        const uploads = await listClientLogs(token, { operator: scope });
        setClientRows(uploads.uploads || []);
      } else {
        setClientRows([]);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }, [token, date, scope]);

  useEffect(() => { void load(); }, [load]);

  const openFile = async (file: LogFileEntry) => {
    if (!token) return;
    setBusy(true);
    try {
      const result = await readLogFile(token, {
        date,
        rel: file.rel,
        node_id: file.node_id,
        operator: scope || undefined,
      });
      setOpened({
        name: result.name || file.name,
        group: file.node_name || result.group || "",
        text: result.text,
        bytes: result.bytes,
        truncated: Boolean(result.truncated),
      });
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const openUpload = async (row: ClientLogUpload) => {
    if (!token) return;
    try {
      setDetail(await readClientLog(token, { node_id: row.node_id, day: row.day, code: row.uploadCode }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  // 「下载这一天」：控制面把清单里的原始文件打成一个 zip。带 token 走 fetch 拿 blob。
  const downloadDay = async () => {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      const query = new URLSearchParams({ date });
      if (scope) query.set("operator", scope);
      const response = await fetch(`/admin/logs/export?${query}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error(`导出失败：HTTP ${response.status}`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `beatrice-${scope || "service"}-${date}.zip`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  // 「按编号」是独立维度：编号唯一，直接定位那一次上报。
  const searchByCode = async (event: FormEvent) => {
    event.preventDefault();
    if (!token || !code.trim()) return;
    setBusy(true);
    setError("");
    try {
      const result = await listClientLogs(token, { code: code.trim(), operator: scope || undefined });
      if (result.uploads?.length === 1) {
        const row = result.uploads[0];
        setDetail(await readClientLog(token, { node_id: row.node_id, day: row.day, code: row.uploadCode }));
      } else if (!result.uploads?.length) {
        setError("没有找到这个编号的上报记录。");
      } else {
        setClientRows(result.uploads || []);
        setError(`这个编号有 ${result.uploads.length} 条记录，已在下方列出。`);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const totalBytes = useMemo(
    () => files.reduce((sum, file) => sum + Number(file.bytes || 0), 0),
    [files]
  );

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">日志</h1>
          <p className="page-desc">
            按<strong>日期</strong>列出这一天的日志<strong>文件</strong>。范围「全部」是控制面与各节点的进程日志；
            选某个<strong>账号</strong>则看该账号的 daemon 与客户端上报。点文件看内容，或整天下载。
            日志按天归档，保留 30 天。
          </p>
        </div>
        <div className="row">
          <button className="secondary" disabled={busy} onClick={() => void downloadDay()} type="button">
            <IconDownload />下载这一天
          </button>
          <button className="icon-btn" disabled={busy} onClick={() => void load()} title="刷新" type="button">
            <IconRefresh />
          </button>
        </div>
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
        {busy ? "加载中…" : `${files.length} 个文件 · 共 ${bytes(totalBytes)}`}
      </p>

      <section className="panel">
        {files.length === 0
          ? <div className="empty">
              {busy ? "加载中…" : "这一天没有日志文件。换一天，或检查范围。"}
            </div>
          : <div className="table-wrap"><table>
              <thead><tr><th>文件</th><th>来源</th><th>分类</th><th>大小</th><th>更新时间</th><th /></tr></thead>
              <tbody>{files.map((file) => <tr key={`${file.node_id}-${file.rel}`}>
                <td className="mono">{file.name}</td>
                <td>{file.node_name || file.node_id}</td>
                <td className="muted">{file.group || "进程"}</td>
                <td>{bytes(file.bytes)}</td>
                <td>{time(file.mtimeMs)}</td>
                <td><button className="btn sm secondary" disabled={busy} onClick={() => void openFile(file)} type="button">查看</button></td>
              </tr>)}</tbody>
            </table></div>}
      </section>

      {scope && clientRows.length > 0 && <section className="panel">
        <h3>客户端上报</h3>
        <p className="muted">该账号历史上报（编号 / 环境）。要按天取正文，点上面清单里对应的文件。</p>
        <div className="table-wrap"><table>
          <thead><tr><th>编号</th><th>时间</th><th>平台</th><th>版本</th><th>原因</th><th>节点</th><th /></tr></thead>
          <tbody>{clientRows.slice(0, 50).map((row) => <tr key={`${row.node_id}/${row.day}/${row.uploadCode}`}>
            <td className="mono"><strong>{row.uploadCode}</strong></td>
            <td>{time(row.receivedAt)}</td>
            <td>{row.platform || "-"}</td>
            <td>{row.appVersion || "-"}</td>
            <td>{reasonLabel(row.reason)}</td>
            <td>{row.node_name || row.node_id}</td>
            <td><button className="btn sm secondary" onClick={() => void openUpload(row)} type="button">查看</button></td>
          </tr>)}</tbody>
        </table></div>
      </section>}

      {opened && <Modal
        open
        onClose={() => setOpened(null)}
        title={opened.name}
        footer={<button className="btn secondary" onClick={() => setOpened(null)} type="button">关闭</button>}
      >
        <div className="muted" style={{ marginBottom: 8 }}>{[opened.group, bytes(opened.bytes)].filter(Boolean).join(" · ")}</div>
        {opened.truncated && <div className="err">文件过大，只显示了前面一部分。要完整内容请「下载这一天」。</div>}
        <pre style={{ maxHeight: "65vh", overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 12 }}>
          {opened.text || "（空文件）"}
        </pre>
      </Modal>}

      {detail && <Modal
        open
        onClose={() => setDetail(null)}
        title={`日志 ${detail.uploadCode}`}
        footer={<>
          <button className="btn secondary" onClick={() => setDetail(null)} type="button">关闭</button>
          <button className="btn" onClick={() => {
            const url = URL.createObjectURL(new Blob([detail.text], { type: "application/x-ndjson;charset=utf-8" }));
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = `beatrice-${detail.uploadCode}-${detail.day}.jsonl`;
            anchor.click();
            URL.revokeObjectURL(url);
          }} type="button"><IconDownload />下载</button>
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
