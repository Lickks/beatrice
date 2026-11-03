// 节点详情「会话」分区：节点上的真实会话，每页 50 条，「只看运行中」只过滤当前页。
// 运行中以会话 id 是否在对应引擎 live_sessions.sessions 里为准；该引擎 available=false 时显示「不可用」。
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { listNodeSessions, type AdminData, type EngineKey } from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import { Copyable, RelTime, StatusMark, Switch, Table, usePersistedState } from "../../ui";
import type { Column } from "../../ui";
import { engineKeyOf, num, sessionLive, type LiveIndex } from "./nodeData";

const PAGE_SIZE = 50;

type SessionRow = {
  id: string;
  operator: string;
  operatorId: string | null;
  engine: EngineKey | null;
  engineText: string;
  resume: string | null;
  workspace: string;
  live: "running" | "idle" | "unknown";
  interrupted: boolean;
  updated: string | null;
};

function engineText(key: EngineKey | null, raw: unknown): string {
  if (key === "claude") return "Claude Code";
  if (key === "codex") return "Codex";
  return String(raw ?? "") || "—";
}

function rowsOf(d: AdminData, idx: LiveIndex): SessionRow[] {
  const list = (Array.isArray(d.sessions) ? d.sessions : []) as AdminData[];
  return list.map((s, i) => {
    const operatorId = s.operator_id ? String(s.operator_id) : null;
    const engine = engineKeyOf(s.engine);
    const id = String(s.id ?? s.resume_id ?? i);
    return {
      id,
      operator: String(s.operator_name ?? s.operator ?? "—"),
      operatorId,
      engine,
      engineText: engineText(engine, s.engine),
      resume: s.resume_id ? String(s.resume_id) : null,
      workspace: String(s.workspace_name || s.workspace_path || "—"),
      live: sessionLive(idx, operatorId, engine, id),
      interrupted: String(s.status ?? "") === "interrupted",
      updated: typeof s.updated_at === "string" ? s.updated_at : null,
    };
  });
}

function statusMark(r: SessionRow) {
  if (r.live === "unknown") return <StatusMark tone="off">不可用</StatusMark>;
  if (r.live === "running") return <StatusMark tone="busy">运行中</StatusMark>;
  if (r.interrupted) return <StatusMark tone="warn">已中断</StatusMark>;
  return <StatusMark tone="off">空闲</StatusMark>;
}

export function SessionsPanel({ nodeId, live }: { nodeId: string; live: LiveIndex }) {
  const token = useAuth().token ?? "";
  const [page, setPage] = useState(0);
  const [tick, setTick] = useState(0);
  const [liveOnly, setLiveOnly] = usePersistedState<boolean>("node-sessions:live-only", false);
  const [data, setData] = useState<AdminData | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    listNodeSessions(token, nodeId, PAGE_SIZE, page * PAGE_SIZE)
      .then((d) => {
        if (!alive) return;
        setData(d);
        setError(null);
      })
      .catch((e) => {
        if (alive) setError(e);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [token, nodeId, page, tick]);

  const all = data ? rowsOf(data, live) : [];
  const total = data ? (num(data.total) ?? all.length) : 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const runningOnPage = all.filter((r) => r.live === "running").length;
  const shown = liveOnly ? all.filter((r) => r.live === "running") : all;

  const columns: Column<SessionRow>[] = [
    {
      key: "operator",
      title: "账号",
      priority: 1,
      render: (r) => (r.operatorId ? <Link to={`/operators/${r.operatorId}`}>{r.operator}</Link> : r.operator),
    },
    {
      key: "resume",
      title: "会话 ID",
      priority: 2,
      render: (r) => (r.resume ? <Copyable value={r.resume} mono>{r.resume}</Copyable> : <span className="muted">未建立</span>),
    },
    { key: "engine", title: "引擎", priority: 2, render: (r) => r.engineText },
    { key: "workspace", title: "工作区", priority: 3, render: (r) => r.workspace },
    { key: "status", title: "状态", priority: 1, render: (r) => statusMark(r) },
    { key: "updated", title: "最后更新", priority: 3, render: (r) => <RelTime value={r.updated} /> },
  ];

  return (
    <div className="node-sessions">
      <div className="node-toolbar">
        <label className="node-live-toggle">
          <Switch label="只看运行中" checked={liveOnly} onChange={setLiveOnly} />
          <span>只看运行中</span>
        </label>
        <span className="muted">
          {data ? `共 ${total} 条，本页 ${runningOnPage} 条在运行` : "加载中…"}
        </span>
        <span className="node-block-tools">
          <button type="button" className="btn" disabled={loading} onClick={() => setTick((t) => t + 1)}>
            刷新
          </button>
        </span>
      </div>

      {error ? (
        <div className="node-inline-error">
          <span className="tone-bad">{`■ 会话列表不可用：${friendlyError(error)}`}</span>
          <button type="button" className="link" onClick={() => setTick((t) => t + 1)}>
            重试
          </button>
        </div>
      ) : (
        <Table<SessionRow>
          label="节点会话列表"
          columns={columns}
          rows={data ? shown : undefined}
          rowKey={(r) => r.id}
          loading={loading && !data}
          emptyText={liveOnly ? "当前没有正在运行的会话" : "该节点还没有真实会话"}
        />
      )}

      <div className="node-pager">
        <button type="button" className="btn" disabled={page === 0 || loading} onClick={() => setPage((p) => p - 1)}>
          上一页
        </button>
        <span className="muted">{`第 ${page + 1} / ${pages} 页`}</span>
        <button
          type="button"
          className="btn"
          disabled={page + 1 >= pages || loading}
          onClick={() => setPage((p) => p + 1)}
        >
          下一页
        </button>
      </div>
    </div>
  );
}
