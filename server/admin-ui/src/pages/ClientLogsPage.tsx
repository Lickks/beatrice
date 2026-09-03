/**
 * 客户端日志页 —— 按用户口述的上传编号取回桌面端的运行记录。
 *
 * 上报落在**收到它的那个节点**上，管理员手里只有编号、不知道是哪台，所以列表由控制面对
 * 所有节点扇出汇总（`admin_client_log_list`）。逐节点失败会单独列出来而不是让整页报错：
 * 一台离线时，最需要看的日志往往恰恰在那台上，其余节点的记录不该跟着看不到。
 */
import { FormEvent, useCallback, useEffect, useState } from "react";
import {
  listClientLogs,
  readClientLog,
  type ClientLogDetail,
  type ClientLogUpload,
} from "../api";
import { useAuth } from "../auth";
import Modal from "../components/Modal";
import { IconDownload, IconRefresh } from "../icons";

const REASON_LABELS: Record<string, string> = {
  manual: "用户手动上传",
  "crash-immediate": "崩溃即时",
  "crash-backfill": "崩溃补传",
};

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

function time(value: unknown): string {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return "不可用";
  return new Date(parsed).toLocaleString("zh-CN", { hour12: false });
}

function reasonLabel(value: unknown): string {
  const raw = String(value || "");
  return REASON_LABELS[raw] || raw || "不可用";
}

function environment(row: ClientLogUpload): string {
  return (
    [row.appVersion && `v${row.appVersion}`, row.platform, row.arch, row.osVersion]
      .filter(Boolean)
      .join(" · ") || "不可用"
  );
}

export default function ClientLogsPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<ClientLogUpload[]>([]);
  const [nodeErrors, setNodeErrors] = useState<{ node_id: string; error: string }[]>([]);
  const [code, setCode] = useState("");
  const [operator, setOperator] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<ClientLogDetail | null>(null);
  const [detailBusy, setDetailBusy] = useState("");

  const load = useCallback(
    async (filters: { code: string; operator: string }) => {
      if (!token) return;
      setLoading(true);
      try {
        const result = await listClientLogs(token, {
          code: filters.code.trim() || undefined,
          operator: filters.operator.trim() || undefined,
        });
        setRows(result.uploads || []);
        setNodeErrors(result.errors || []);
        setError("");
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        setLoading(false);
      }
    },
    [token]
  );

  useEffect(() => {
    void load({ code: "", operator: "" });
  }, [load]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void load({ code, operator });
  };

  const open = async (row: ClientLogUpload) => {
    if (!token) return;
    setDetailBusy(row.uploadCode);
    try {
      setDetail(
        await readClientLog(token, {
          node_id: row.node_id,
          day: row.day,
          code: row.uploadCode,
        })
      );
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setDetailBusy("");
    }
  };

  // 下载走 Blob 而不是给后端加一个文件端点:正文已经在手里了,再往返一次没有意义,
  // 也省得为下载单开一条不带 admin token 的公开链接。
  const download = (item: ClientLogDetail) => {
    const url = URL.createObjectURL(
      new Blob([item.text], { type: "application/x-ndjson;charset=utf-8" })
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `beatrice-${item.uploadCode}-${item.day}.jsonl`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">客户端日志</h1>
          <p className="page-desc">
            用户在客户端「设置 · 关于」里上传的运行记录。让报障的人把<strong>上传编号</strong>
            告诉你，在这里按编号找出来即可；日志保留 30 天，到期自动删除。
          </p>
        </div>
        <button
          className="icon-btn"
          disabled={loading}
          onClick={() => void load({ code, operator })}
          title="刷新"
          type="button"
        >
          <IconRefresh />
        </button>
      </div>

      <form className="row" onSubmit={submit} style={{ display: "flex", gap: 8, marginBottom: 16 }}>
        <input
          onChange={(event) => setCode(event.target.value)}
          placeholder="上传编号（大小写和连字符都不影响）"
          style={{ flex: "1 1 280px" }}
          value={code}
        />
        <input
          onChange={(event) => setOperator(event.target.value)}
          placeholder="账号（可留空）"
          style={{ flex: "0 1 200px" }}
          value={operator}
        />
        <button className="btn" disabled={loading} type="submit">
          查询
        </button>
      </form>

      {error && <div className="err">{error}</div>}
      {nodeErrors.map((item) => (
        <div className="err" key={item.node_id}>
          节点 {item.node_id} 没查到：{item.error}（其余节点的记录仍在下面）
        </div>
      ))}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>上传编号</th>
              <th>账号</th>
              <th>上传时间</th>
              <th>原因</th>
              <th>客户端环境</th>
              <th>节点</th>
              <th>大小</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.node_id}/${row.day}/${row.uploadCode}`}>
                <td>
                  <strong>{row.uploadCode}</strong>
                </td>
                <td>{row.operator || "不可用"}</td>
                <td>{time(row.receivedAt)}</td>
                <td>
                  {reasonLabel(row.reason)}
                  {row.crashAtMs ? (
                    <div className="muted">崩溃于 {time(row.crashAtMs)}</div>
                  ) : null}
                </td>
                <td>{environment(row)}</td>
                <td>{row.node_name || row.node_id}</td>
                <td>{bytes(row.bytes)}</td>
                <td>
                  <button
                    className="btn sm secondary"
                    disabled={detailBusy === row.uploadCode}
                    onClick={() => void open(row)}
                    type="button"
                  >
                    {detailBusy === row.uploadCode ? "打开中" : "查看"}
                  </button>
                </td>
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td className="muted" colSpan={8}>
                  {loading ? "加载中…" : "还没有上传记录"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {detail && (
        <Modal
          footer={
            <>
              <button className="btn secondary" onClick={() => setDetail(null)} type="button">
                关闭
              </button>
              <button className="btn" onClick={() => download(detail)} type="button">
                <IconDownload />
                下载
              </button>
            </>
          }
          onClose={() => setDetail(null)}
          open
          title={`日志 ${detail.uploadCode}`}
        >
          <div className="muted" style={{ marginBottom: 8 }}>
            {[
              detail.meta.operator,
              detail.day,
              reasonLabel(detail.meta.reason),
              environment(detail.meta as ClientLogUpload),
              bytes(detail.bytes),
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
          {detail.truncated && (
            <div className="err">
              正文过大，只显示了前一部分。完整文件在节点服务器上，路径按编号找。
            </div>
          )}
          <pre
            style={{
              maxHeight: "60vh",
              overflow: "auto",
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
              fontSize: 12,
            }}
          >
            {detail.text}
          </pre>
        </Modal>
      )}
    </div>
  );
}
