/**
 * 唯一主角：某一天有哪些日志文件（单位是文件，按北京时间分天）。
 * 唯一主动作：下载单个文件，或「下载这一天」打包成 zip。日志不在页面预览。
 */
import { useEffect, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { friendlyError } from "../../errors";
import { getLogOptions, listClientLogs, listLogFiles, logFileDownloadUrl, type ClientLogUpload, type LogFileEntry } from "../../api";
import { useAuth } from "../../auth";
import { Copyable, EmptyState, ErrorBar, PageHeader, ReadingLine, usePersistedState, useToast } from "../../ui";
import { accountSearch, accountText, useAccounts } from "../usage/accounts";
import { DataGrid, type GridCol } from "../usage/DataGrid";
import { ISO_RE, addDays, bjDateTime, bjISO, fmtBytesLog, num } from "../usage/format";
import { QueryBar, QueryChip, type Opt } from "../usage/QueryBar";
import { useRead } from "../usage/useRead";
import "./LogsPage.css";

const KIND_LABEL: Record<string, string> = { service: "进程日志", daemon: "守护进程", client: "客户端上报" };
const KIND_OPTS: Opt[] = Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }));

/** 上报编号：忽略大小写、空白和连字符；8 位字符规整成 XXXX-XXXX，其余原样。服务端也会规整。 */
function normalizeCode(v: string): string {
  const s = v.trim().replace(/[\s-]/g, "").toUpperCase();
  return /^[A-Z0-9]{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4)}` : v.trim();
}

function saveBlob(blob: Blob, name: string) {
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export function LogsPage() {
  const token = useAuth().token ?? "";
  const toast = useToast();
  const [sp, setSp] = useSearchParams();
  const [storedScope, setStoredScope] = usePersistedState<string>("logs.scope", "");
  const [storedKind, setStoredKind] = usePersistedState<string>("logs.kind", "");
  const accounts = useAccounts(token);

  const today = bjISO();
  const dateParam = sp.get("date") ?? "";
  const date = ISO_RE.test(dateParam) && dateParam <= today ? dateParam : today;
  // 旧参数 operator=<用户名> 等同于 scope=operator:<用户名>
  const legacyOp = sp.get("operator") ?? "";
  const scope = sp.has("scope") ? sp.get("scope") ?? "" : legacyOp ? `operator:${legacyOp}` : storedScope;
  // 兼容入口 /logs?operator=<登录名>（账号详情「查看日志」）：等同 scope=operator:<登录名>，换成 ?scope= 且不新增历史。
  useEffect(() => {
    if (!sp.has("operator")) return;
    const n = new URLSearchParams(sp);
    const legacy = n.get("operator") ?? "";
    n.delete("operator");
    if (legacy && !n.has("scope")) n.set("scope", `operator:${legacy}`);
    setSp(n, { replace: true });
    // 只在地址里出现旧参数时换写一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sp]);
  const kindRaw = sp.has("kind") ? sp.get("kind") ?? "" : storedKind;
  const kind = KIND_LABEL[kindRaw] ? kindRaw : "";

  const [downloading, setDownloading] = useState(false);
  const files = useRead(
    () => listLogFiles(token, { date, scope: scope || undefined }),
    [token, date, scope]
  );
  const options = useRead(() => getLogOptions(token, { date }), [token, date]);

  const nodes = options.data?.nodes ?? [];
  const operators = options.data?.operators ?? [];
  const scopeOpts: Opt[] = [
    { value: "service", label: "控制面", group: "平台" },
    ...nodes.map((n): Opt => ({ value: `node:${n.id}`, label: n.name, group: "节点" })),
    ...operators.map((o): Opt => {
      const u = accounts.find(o.id, o.username);
      return {
        value: `operator:${o.username}`,
        label: accountText(u, o.username),
        sub: o.home_node_name,
        group: "账号",
        search: u ? accountSearch(u) : o.username,
      };
    }),
  ];
  const scopeLabel = (v: string) => scopeOpts.find((o) => o.value === v)?.label ?? v;
  const nodeName = (id: string) => nodes.find((n) => n.id === id)?.name ?? id;

  const patch = (p: Record<string, string | undefined>) => {
    const n = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(p)) {
      if (v) n.set(k, v);
      else n.delete(k);
    }
    setSp(n);
  };
  const pickDate = (iso: string) => patch({ date: iso === today ? undefined : iso });
  const pickScope = (v: string) => {
    setStoredScope(v);
    patch({ scope: v || undefined, operator: undefined });
  };
  const pickKind = (v: string) => {
    setStoredKind(v);
    patch({ kind: v || undefined });
  };

  const dateOpts: Opt[] = [0, 1, 2].map((i) => {
    const iso = addDays(today, -i);
    return { value: iso, label: `${i === 0 ? "今天" : i === 1 ? "昨天" : "前天"} · ${iso}` };
  });
  const dateLabel = dateOpts.find((o) => o.value === date)?.label ?? date;

  const allFiles = files.data?.files ?? [];
  const shown = kind ? allFiles.filter((f) => f.kind === kind) : allFiles;
  const totalBytes = shown.reduce((a, f) => a + num(f.bytes), 0);

  // 下载：带 Token 取 blob，保存为规范文件名。
  const getBlob = async (url: string, failPrefix: string): Promise<Blob> => {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`${failPrefix}：HTTP ${r.status}`);
    return r.blob();
  };
  const downloadFile = async (f: LogFileEntry) => {
    setDownloading(true);
    try {
      const url = logFileDownloadUrl({ date, rel: f.rel, node_id: f.node_id, scope: scope || undefined });
      saveBlob(await getBlob(url, "下载失败"), f.name);
    } catch (err) {
      toast({ text: (err as Error).message, tone: "error" });
    } finally {
      setDownloading(false);
    }
  };
  const downloadDay = async () => {
    setDownloading(true);
    try {
      const q = new URLSearchParams({ date });
      if (scope) q.set("scope", scope);
      const name = `beatrice-${(scope || "all").replace(/:/g, "-")}-${date}.zip`;
      saveBlob(await getBlob(`/admin/logs/export?${q}`, "导出失败"), name);
    } catch (err) {
      toast({ text: (err as Error).message, tone: "error" });
    } finally {
      setDownloading(false);
    }
  };

  // 上报编号查询
  const [codeInput, setCodeInput] = useState("");
  const [looking, setLooking] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [found, setFound] = useState<ClientLogUpload[]>([]);
  const [lookupErrors, setLookupErrors] = useState<{ node_id: string; error: string }[]>([]);

  const jumpTo = (u: ClientLogUpload) => {
    const name = accounts.find(u.operator)?.username;
    const p: Record<string, string | undefined> = { date: u.day === today ? undefined : u.day };
    if (name) {
      p.scope = `operator:${name}`;
      p.operator = undefined;
      setStoredScope(`operator:${name}`);
    }
    patch(p);
  };

  const lookup = async (e: FormEvent) => {
    e.preventDefault();
    const code = normalizeCode(codeInput);
    if (!code) return;
    setLooking(true);
    setLookupError(null);
    try {
      const r = await listClientLogs(token, {
        code,
        operator: scope.startsWith("operator:") ? scope.slice("operator:".length) : undefined,
      });
      const uploads = r.uploads ?? [];
      setLookupErrors(r.errors ?? []);
      setFound(uploads);
      if (uploads.length === 0) setLookupError("没有找到这个编号的上报记录。");
      else if (uploads.length === 1) jumpTo(uploads[0]);
    } catch (err) {
      setLookupError(friendlyError(err));
    } finally {
      setLooking(false);
    }
  };

  const kindText = (f: LogFileEntry) => KIND_LABEL[f.kind] ?? f.group;
  const ownerText = (f: LogFileEntry) => {
    const u = accounts.find(f.owner);
    return u ? accountText(u, f.owner) : f.owner;
  };
  const cols: GridCol<LogFileEntry>[] = [
    { key: "name", title: "文件", sort: (f) => f.name, render: (f) => <span className="ellipsis" title={f.name}>{f.name}</span> },
    { key: "kind", title: "类别", sort: (f) => kindText(f), render: (f) => kindText(f) },
    { key: "owner", title: "归属", sort: (f) => ownerText(f), render: (f) => ownerText(f) },
    { key: "bytes", title: "大小", numeric: true, sort: (f) => num(f.bytes), render: (f) => fmtBytesLog(f.bytes) },
    { key: "mtime", title: "更新时间", numeric: true, sort: (f) => num(f.mtimeMs), render: (f) => bjDateTime(f.mtimeMs) },
    {
      key: "dl",
      title: "",
      render: (f) => (
        <button type="button" className="link" disabled={downloading} onClick={() => downloadFile(f)}>
          下载
        </button>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="日志"
        readout={
          <ReadingLine
            items={[
              { key: "sum", label: "文件", value: `${shown.length} 个文件 · 共 ${fmtBytesLog(totalBytes)}` },
              { key: "day", label: "北京时间", value: date },
            ]}
          />
        }
        actions={
          <>
            <button type="button" className="btn" disabled={downloading} onClick={downloadDay}>
              下载这一天
            </button>
            <button type="button" className="btn" disabled={files.loading || downloading} onClick={() => { files.reload(); options.reload(); }}>
              刷新
            </button>
          </>
        }
      />
      <QueryBar
        canClear={!!scope || !!kind}
        onClear={() => {
          setStoredScope("");
          setStoredKind("");
          patch({ scope: undefined, operator: undefined, kind: undefined });
        }}
      >
        <QueryChip
          label="日期"
          valueLabel={dateLabel}
          value={date}
          options={dateOpts}
          onPick={pickDate}
          footer={(close) => (
            <label className="date-pick">
              指定日期（不能选今天之后）
              <input
                className="input"
                type="date"
                max={today}
                value={date}
                onChange={(e) => {
                  if (ISO_RE.test(e.target.value) && e.target.value <= today) {
                    close();
                    pickDate(e.target.value);
                  }
                }}
              />
            </label>
          )}
        />
        <QueryChip
          label="归属"
          valueLabel={scope ? scopeLabel(scope) : undefined}
          value={scope}
          options={scopeOpts}
          onPick={pickScope}
          onClear={scope ? () => pickScope("") : undefined}
        />
        <QueryChip
          label="类别"
          valueLabel={kind ? KIND_LABEL[kind] : undefined}
          value={kind}
          options={KIND_OPTS}
          onPick={pickKind}
          onClear={kind ? () => pickKind("") : undefined}
        />
      </QueryBar>

      <section className="panel">
        <div className="panel-head">
          <h2>上报编号</h2>
          <span className="muted-line">客户端上报的编号，用来定位某次上报</span>
        </div>
        <form className="code-lookup" onSubmit={lookup}>
          <input
            className="input"
            placeholder="按上报编号查，如 AB23-CD45"
            aria-label="上报编号"
            value={codeInput}
            onChange={(e) => setCodeInput(e.target.value)}
          />
          <button type="submit" className="btn" disabled={!codeInput.trim() || looking}>
            {looking ? "查询中…" : "查编号"}
          </button>
        </form>
        {lookupError && <p className="step-error">■ {lookupError}</p>}
        {lookupErrors.map((e) => (
          <ErrorBar
            key={e.node_id}
            error={new Error(`${nodes.find((n) => n.id === e.node_id)?.name ?? e.node_id}：${e.error}`)}
          />
        ))}
        {found.map((u) => {
          const who = accounts.find(u.operator);
          return (
            <div key={u.uploadCode} className="upload-card">
              <div className="upload-head">
                <span>上报编号</span>
                <Copyable value={u.uploadCode} mono>{u.uploadCode}</Copyable>
                <span className="muted-line">客户端上报</span>
              </div>
              <dl className="upload-fields">
                <dt>账号</dt>
                <dd>{who ? accountText(who, u.operator ?? "") : u.operator || "不可用"}</dd>
                <dt>平台</dt>
                <dd>{[u.platform, u.arch].filter((x): x is string => !!x).join(" ") || "不可用"}</dd>
                <dt>应用版本</dt>
                <dd>{u.appVersion || "不可用"}</dd>
                <dt>系统</dt>
                <dd>{u.osVersion || "不可用"}</dd>
                <dt>原因</dt>
                <dd>{u.reason || "不可用"}</dd>
                <dt>上传时间</dt>
                <dd>{bjDateTime(u.receivedAt)}</dd>
                <dt>日期</dt>
                <dd>{u.day}</dd>
                <dt>节点</dt>
                <dd>{u.node_name || nodeName(u.node_id)}</dd>
              </dl>
              <div className="upload-actions">
                <button type="button" className="btn" onClick={() => jumpTo(u)}>
                  看这天的日志
                </button>
                <button
                  type="button"
                  className="link"
                  onClick={() => setFound((list) => list.filter((x) => x.uploadCode !== u.uploadCode))}
                >
                  收起
                </button>
              </div>
            </div>
          );
        })}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>日志文件</h2>
        </div>
        {files.error !== undefined && <ErrorBar error={files.error} onRetry={files.reload} />}
        {files.data?.errors.map((e) => (
          <ErrorBar
            key={e.node_id}
            error={new Error(`${e.node_name ?? nodeName(e.node_id)}：${e.error}`)}
            onRetry={files.reload}
          />
        ))}
        {!files.data && files.error === undefined ? (
          <EmptyState loading text="" />
        ) : (
          <DataGrid<LogFileEntry>
            label="日志文件"
            columns={cols}
            rows={shown}
            rowKey={(f) => `${f.node_id}|${f.rel}`}
            defaultSort={{ key: "mtime", dir: "desc" }}
            emptyText="这一天没有日志文件。换一天，或换归属。"
          />
        )}
      </section>

    </>
  );
}
