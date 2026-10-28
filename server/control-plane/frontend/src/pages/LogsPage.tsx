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
import { Card, PageBody, PageHeader, Segmented } from "../components/ui";
import { IconDownload, IconRefresh } from "../icons";
import "../styles/insights.css";

const KIND_LABELS: Record<string, string> = {
  service: "进程日志",
  daemon: "daemon",
  client: "客户端上报",
};

/** 服务端日志按北京时间分天，页面上的日期和时间都按它显示，跟浏览器所在时区无关。 */
const LOG_TIME_ZONE = "Asia/Shanghai";

function todayBeijing(): string {
  // sv-SE 的日期格式恰好是 YYYY-MM-DD。
  return new Date().toLocaleDateString("sv-SE", { timeZone: LOG_TIME_ZONE });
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
  return new Date(parsed).toLocaleString("zh-CN", { hour12: false, timeZone: LOG_TIME_ZONE });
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

const FILE_COLS = "2.2fr 1.2fr 110px 90px 170px 90px";
const MATCH_COLS = "130px 100px 160px 110px 100px 140px 1fr 110px";

export default function LogsPage() {
  const { token } = useAuth();
  // 账号详情的「查看日志」用 ?operator=<用户名> 预选归属；URL 是唯一入口，页面无 props。
  const [params, setParams] = useSearchParams();
  const [scope, setScope] = useState(params.get("operator") ? `operator:${params.get("operator")}` : "");
  const [date, setDate] = useState(todayBeijing());
  const [options, setOptions] = useState<LogOptions>({ date: "", nodes: [], operators: [] });

  const [files, setFiles] = useState<LogFileEntry[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [code, setCode] = useState("");
  const [matches, setMatches] = useState<ClientLogUpload[] | null>(null);
  const [kind, setKind] = useState("");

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
      setErrors((result.errors || []).map((e) => `${e.node_name || e.node_id}：${e.error}`));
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

  const shown = useMemo(() => (kind ? files.filter((file) => file.kind === kind) : files), [files, kind]);
  const totalBytes = useMemo(
    () => shown.reduce((sum, file) => sum + Number(file.bytes || 0), 0),
    [shown]
  );

  return (
    <>
      <PageHeader
        title="日志"
        desc={busy ? "加载中…" : `${shown.length} 个文件 · 共 ${bytes(totalBytes)}`}
        actions={
          <>
            <button className="secondary" disabled={busy} onClick={() => void downloadDay()} type="button">
              <IconDownload />下载这一天
            </button>
            <button className="icon-btn" disabled={busy} onClick={() => void load()} title="刷新" type="button">
              <IconRefresh />
            </button>
          </>
        }
      />
      <PageBody>
        <form className="ins-bar" onSubmit={(e) => void searchByCode(e)}>
          <Segmented
            value={kind}
            onChange={setKind}
            options={[
              { value: "", label: "全部" },
              { value: "service", label: "进程日志" },
              { value: "daemon", label: "daemon" },
              { value: "client", label: "客户端上报" },
            ]}
          />
          <label className="ins-field">
            归属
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
          <label className="ins-field">
            日期（北京时间）
            <input type="date" value={date} max={todayBeijing()} onChange={(e) => setDate(e.target.value)} />
          </label>
          <span className="sp" />
          <input
            className="input"
            placeholder="客户端上报编号（如 AB23-CD45，填了就直接找）"
            aria-label="上传编号"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <button className="secondary" disabled={busy} type="submit">查编号</button>
        </form>

        {error && <p className="err">{error}</p>}
        {errors.map((item) => <p className="resource-warning" key={item}>{item}</p>)}

        {matches && (
          <Card pad={false} className="grid ins-grid wide">
            <div className="sec-t">
              编号 {code.trim()} 的匹配
              <span className="r">
                <button className="quiet sm" type="button" onClick={() => setMatches(null)}>收起</button>
              </span>
            </div>
            <div className="gr th" style={{ gridTemplateColumns: MATCH_COLS }}>
              <span>编号</span><span>日期</span><span>上传时间</span><span>平台</span>
              <span>应用版本</span><span>系统</span><span>原因</span><span>节点</span>
            </div>
            {matches.length === 0 && <div className="ins-empty">没有匹配</div>}
            {matches.map((row) => (
              <div className="gr" key={`${row.node_id}/${row.day}/${row.uploadCode}`} style={{ gridTemplateColumns: MATCH_COLS }}>
                <span className="c mono"><strong>{row.uploadCode}</strong></span>
                <span className="c num">{row.day}</span>
                <span className="c num">{time(row.receivedAt)}</span>
                <span className="c">{[row.platform, row.arch].filter(Boolean).join(" ") || "-"}</span>
                <span className="c">{row.appVersion || "-"}</span>
                <span className="c">{row.osVersion || "-"}</span>
                <span className="c">{row.reason || "-"}</span>
                <span className="c">{row.node_name || row.node_id}</span>
              </div>
            ))}
          </Card>
        )}

        <Card pad={false} className="grid ins-grid">
          <div className="gr th" style={{ gridTemplateColumns: FILE_COLS }}>
            <span>文件</span><span>归属</span><span>类别</span><span className="r">大小</span><span>更新时间</span><span />
          </div>
          {shown.length === 0 && (
            <div className="ins-empty">{busy ? "加载中…" : "这一天没有日志文件。换一天，或换归属。"}</div>
          )}
          {shown.map((file) => (
            <div className="gr" key={`${file.node_id}-${file.rel}`} style={{ gridTemplateColumns: FILE_COLS }}>
              <span className="c mono" title={file.name}>{file.name}</span>
              <span className="c v">{file.kind === "service" ? (file.node_name || file.node_id) : file.owner}</span>
              <span className="c">{KIND_LABELS[file.kind] || file.group}</span>
              <span className="c r num">{bytes(file.bytes)}</span>
              <span className="c num">{time(file.mtimeMs)}</span>
              <span className="c r">
                <button className="btn sm secondary" disabled={busy} onClick={() => void downloadFile(file)} type="button">
                  <IconDownload />下载
                </button>
              </span>
            </div>
          ))}
        </Card>
      </PageBody>
    </>
  );
}
