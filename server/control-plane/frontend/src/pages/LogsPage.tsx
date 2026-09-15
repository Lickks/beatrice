/**
 * 日志页 —— **唯一的日志入口**，单位是**日志文件**。
 *
 * 不是「把每一条日志行铺一屏」——那是把过滤工作丢给人。这里只给你**这一天有哪些文件**
 * （文件名、归属、大小、时间），然后**下载**：单个文件，或这一天整包。
 *
 * 归属是**一个面**上的选择——都回答「这份日志归谁」：
 *  - **控制面**：平台自己的进程日志；
 *  - **某台节点**：那台节点的进程日志；
 *  - **某个账号**：它的 daemon（cc-mgr / codex / ssh-helper）与客户端上报。
 * 默认「全部归属」= 上面所有。不预览：日志是文件，看完要留底。
 *
 * 日期是唯一的时间维度（日志按天归档）。文件名一律是规范名 ``<归属>-<日期>.<扩展名>``。
 */
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";

import {
  getLogOptions,
  listClientLogs,
  listLogFiles,
  logFileDownloadUrl,
  type ClientLogUpload,
  type LogFileEntry,
  type LogOptions,
} from "../api";
import { useAuth } from "../auth";
import { IconDownload, IconRefresh } from "../icons";

const KIND_LABELS: Record<string, string> = {
  service: "进程日志",
  daemon: "daemon",
  client: "客户端上报",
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

/** 下载一个 blob：日志与整包都走这里，省得两处各写一遍 a.click。 */
function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export default function LogsPage() {
  const { token } = useAuth();
  // 账号详情的「查看日志」用 ?operator=<用户名> 预选归属；URL 是唯一入口，页面无 props。
  const [params, setParams] = useSearchParams();
  const [scope, setScope] = useState(params.get("operator") ? `operator:${params.get("operator")}` : "");
  const [date, setDate] = useState(todayUtc());
  const [options, setOptions] = useState<LogOptions>({ date: "", nodes: [], operators: [] });

  const [files, setFiles] = useState<LogFileEntry[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [code, setCode] = useState("");
  const [matches, setMatches] = useState<ClientLogUpload[] | null>(null);

  // URL 里的账号是外部入口（账号详情），跟着它走；其余归属的切换只改本地状态。
  const urlOperator = params.get("operator") || "";
  useEffect(() => {
    if (urlOperator) setScope(`operator:${urlOperator}`);
  }, [urlOperator]);

  useEffect(() => {
    if (!token) return;
    void getLogOptions(token, { date })
      .then(setOptions)
      .catch(() => setOptions({ date, nodes: [], operators: [] }));
  }, [token, date]);

  const scopeToken = scope.startsWith("operator:") ? scope.slice("operator:".length) : "";

  const load = useCallback(async () => {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      const result = await listLogFiles(token, { date, scope: scope || undefined });
      setFiles(result.files || []);
      setErrors((result.errors || []).map((e) => `${e.node_id}：${e.error}`));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }, [token, date, scope]);

  useEffect(() => { void load(); }, [load]);

  const changeScope = (next: string) => {
    setScope(next);
    const updated = new URLSearchParams(params);
    if (next.startsWith("operator:")) updated.set("operator", next.slice("operator:".length));
    else updated.delete("operator");
    setParams(updated, { replace: true });
  };

  // 单文件下载：带 token 走 fetch 拿 blob（附件响应不能只靠 <a href>）。
  const downloadFile = async (file: LogFileEntry) => {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      const url = logFileDownloadUrl({
        date,
        rel: file.rel,
        node_id: file.node_id,
        scope: scope || undefined,
      });
      const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`);
      saveBlob(await response.blob(), file.name);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  // 「下载这一天」：控制面把清单里的原始文件打成一个 zip。
  const downloadDay = async () => {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      const query = new URLSearchParams({ date });
      if (scope) query.set("scope", scope);
      const response = await fetch(`/admin/logs/export?${query}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error(`导出失败：HTTP ${response.status}`);
      const label = (scope || "all").replace(":", "-");
      saveBlob(await response.blob(), `beatrice-${label}-${date}.zip`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  // 按编号定位：编号唯一，列出那一次上报（正文仍在清单里按天取）。
  const searchByCode = async (event: FormEvent) => {
    event.preventDefault();
    if (!token || !code.trim()) return;
    setBusy(true);
    setError("");
    try {
      const result = await listClientLogs(token, { code: code.trim(), operator: scopeToken || undefined });
      const rows = result.uploads || [];
      setMatches(rows);
      if (rows.length === 1) {
        // 有唯一匹配就切到那一天、那个账号，省得人再自己找。上报里存的 operator 是
        // **user_id**，要用归属候选项反查用户名（默认 scope 下没有候选项就不切账号）。
        const row = rows[0];
        setDate(row.day);
        const owner = options.operators.find((op) => op.id && op.id === row.operator);
        if (owner) changeScope(`operator:${owner.username}`);
      } else if (!rows.length) {
        setError("没有找到这个编号的上报记录。");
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
            按<strong>日期</strong>列出这一天的日志<strong>文件</strong>，按<strong>归属</strong>
            （控制面 / 节点 / 账号）收拢。日志按天归档、保留 30 天，<strong>只供下载、不预览</strong>
            ——单独下一个文件，或整个归属打成一个 zip。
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
        <label style={{ flex: "0 1 240px" }}>归属
          <select value={scope} onChange={(e) => changeScope(e.target.value)}>
            <option value="">全部归属</option>
            <option value="service">控制面</option>
            {options.nodes.map((node) => (
              <option key={node.id} value={`node:${node.id}`}>{node.name}（节点）</option>
            ))}
            {options.operators.map((op) => (
              <option key={op.username} value={`operator:${op.username}`}>
                {op.username}（账号 · {op.home_node_name || op.home_node_id}）
              </option>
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

      {matches && <section className="panel">
        <h3>编号 {code.trim()} 的匹配</h3>
        <div className="table-wrap"><table>
          <thead><tr><th>编号</th><th>日期</th><th>上传时间</th><th>平台</th><th>节点</th></tr></thead>
          <tbody>{matches.map((row) => <tr key={`${row.node_id}/${row.day}/${row.uploadCode}`}>
            <td className="mono"><strong>{row.uploadCode}</strong></td>
            <td>{row.day}</td>
            <td>{time(row.receivedAt)}</td>
            <td>{row.platform || "-"}</td>
            <td>{row.node_name || row.node_id}</td>
          </tr>)}</tbody>
        </table></div>
      </section>}

      <section className="panel">
        {files.length === 0
          ? <div className="empty">
              {busy ? "加载中…" : "这一天没有日志文件。换一天，或换归属。"}
            </div>
          : <div className="table-wrap"><table>
              <thead><tr><th>文件</th><th>归属</th><th>类别</th><th>大小</th><th>更新时间</th><th /></tr></thead>
              <tbody>{files.map((file) => <tr key={`${file.node_id}-${file.rel}`}>
                <td className="mono">{file.name}</td>
                <td>{file.kind === "service" ? (file.node_name || file.node_id) : file.owner}</td>
                <td className="muted">{KIND_LABELS[file.kind] || file.group}</td>
                <td>{bytes(file.bytes)}</td>
                <td>{time(file.mtimeMs)}</td>
                <td><button className="btn sm secondary" disabled={busy} onClick={() => void downloadFile(file)} type="button">
                  <IconDownload />下载
                </button></td>
              </tr>)}</tbody>
            </table></div>}
      </section>
    </div>
  );
}
