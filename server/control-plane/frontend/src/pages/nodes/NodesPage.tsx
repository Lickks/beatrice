// 页面主角：节点有没有掉线、磁盘与内存吃不吃紧、有没有等待批准的新节点。
// 主动作：点一条进节点详情；页头的「立即采集全部节点」「新建节点」。
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import {
  checkEngineUpdates,
  createNode,
  getEngineNodeVersions,
  getNodeRuntimeSnapshot,
  listNodeRegistrations,
  listNodes,
  type ControlPlaneNode,
  type NodeRegistration,
} from "../../api";
import { useAuth } from "../../auth";
import { fmtPercent, parseTime } from "../../format";
import { friendlyError } from "../../errors";
import {
  ErrorBar,
  Modal,
  OneTimeSecret,
  PageHeader,
  ReadingLine,
  RelTime,
  StatusMark,
  Table,
  usePersistedState,
  useToast,
} from "../../ui";
import type { Column } from "../../ui";
import { NodeBar } from "./NodeBar";
import { RegistrationList } from "./RegistrationList";
import {
  AUTO_REFRESH_MS,
  ENGINES,
  ENGINE_SHORT,
  fmtBytes,
  hasUpdate,
  hhmmss,
  nodeStatusInfo,
  readMetrics,
  statusRank,
  sumOf,
  type EngineVersions,
  type Metrics,
  type Snap,
} from "./nodeData";
import "./nodes.css";

type SortKey = "name" | "status" | "cpu" | "memory" | "disk" | "users" | "sessions" | "heartbeat";
type Sort = { key: SortKey; dir: "asc" | "desc" };

const NODE_SORT_DEFAULT: Sort = { key: "name", dir: "asc" };
const NODE_SORT_KEYS: SortKey[] = ["name", "status", "cpu", "memory", "disk", "users", "sessions", "heartbeat"];

/** 浏览器里存的排序不认识（key 或 dir 不合法）就用默认。 */
function validNodeSort(v: unknown): Sort {
  const o = v as Partial<Sort> | null;
  const ok = !!o && NODE_SORT_KEYS.includes(o.key as SortKey) && (o.dir === "asc" || o.dir === "desc");
  return ok ? (o as Sort) : NODE_SORT_DEFAULT;
}

type Board = {
  nodes?: ControlPlaneNode[];
  snaps: Record<string, Snap>;
  regs: NodeRegistration[];
  versions?: EngineVersions["nodes"];
  latest: EngineVersions["latest"];
  updatedAt: Date | null;
};

type Row = { node: ControlPlaneNode; m: Metrics };

function sortValue(row: Row, key: SortKey): number | string {
  const { node, m } = row;
  switch (key) {
    case "name":
      return node.name;
    case "status":
      return statusRank(node.status);
    case "cpu":
      return m.cpu ?? -Infinity;
    case "memory":
      return m.mem ?? -Infinity;
    case "disk":
      return m.disk ?? -Infinity;
    case "users":
      return m.users ?? -Infinity;
    case "sessions":
      return m.sessions ?? -Infinity;
    case "heartbeat":
      return parseTime(node.last_heartbeat_at)?.getTime() ?? -Infinity;
  }
}

function compareRows(a: Row, b: Row, sort: Sort): number {
  const x = sortValue(a, sort.key);
  const y = sortValue(b, sort.key);
  let c: number;
  if (typeof x === "string" && typeof y === "string") c = x.localeCompare(y, "zh-CN");
  else c = (x as number) < (y as number) ? -1 : (x as number) > (y as number) ? 1 : 0;
  return sort.dir === "asc" ? c : -c;
}

/** 占用条；未知显示「不可用」。 */
function usageCell(value: number | null, title?: string) {
  return (
    <span title={title}>
      <NodeBar value={value} text={value == null ? "" : fmtPercent(value)} />
    </span>
  );
}

export function NodesPage() {
  const token = useAuth().token ?? "";
  const navigate = useNavigate();
  const notify = useToast();

  const [board, setBoard] = useState<Board>({ snaps: {}, regs: [], latest: {}, updatedAt: null });
  const [reading, setReading] = useState<"auto" | "full" | null>(null);
  const [pageErr, setPageErr] = useState<unknown>(null);
  const [paused, setPaused] = useState(false);
  const [q, setQ] = useState("");
  const [stored, setSort] = usePersistedState<Sort>("nodes:sort", NODE_SORT_DEFAULT);
  const sort = validNodeSort(stored);
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [publicUrl, setPublicUrl] = useState("");
  const [secret, setSecret] = useState<string | null>(null);

  // full = 立即采集：节点即时探测 + 刷新引擎最新版本；否则只读心跳快照。
  const run = useCallback(
    async (full: boolean) => {
      setReading(full ? "full" : "auto");
      try {
        const nodes = await listNodes(token);
        const entries = await Promise.all(
          nodes.map(async (n) => {
            try {
              const data = await getNodeRuntimeSnapshot(token, n.id, full ? true : undefined);
              return [n.id, { data, error: null }] as const;
            } catch (e) {
              return [n.id, { error: friendlyError(e) }] as const;
            }
          })
        );
        const regs = await listNodeRegistrations(token);
        const ver = await getEngineNodeVersions(token);
        const latest = full ? (await checkEngineUpdates(token)).versions : undefined;
        setBoard((b) => ({
          nodes,
          snaps: Object.fromEntries(entries),
          regs,
          versions: ver.nodes,
          latest: latest ?? b.latest,
          updatedAt: new Date(),
        }));
        setPageErr(null);
      } catch (e) {
        setPageErr(e);
      } finally {
        setReading(null);
      }
    },
    [token]
  );

  // 首次进入即时采集。
  useEffect(() => {
    void run(true);
  }, [run]);

  // 自动刷新：每 60 秒，页面可见时；回到前台补读一次；暂停后不再自动刷新。
  useEffect(() => {
    if (paused) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void run(false);
    }, AUTO_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void run(false);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [paused, run]);

  const nodes = board.nodes ?? [];
  const now = new Date();
  const rows: Row[] = nodes.map((node) => ({ node, m: readMetrics(node, board.snaps[node.id], now) }));
  const needle = q.trim().toLowerCase();
  const shown = rows
    .filter(
      ({ node }) =>
        !needle ||
        node.name.toLowerCase().includes(needle) ||
        (node.public_url ?? "").toLowerCase().includes(needle) ||
        node.id.toLowerCase().includes(needle)
    )
    .sort((a, b) => compareRows(a, b, sort));

  const online = nodes.filter((n) => statusRank(n.status) === 0).length;
  const sumM = (pick: (m: Metrics) => number | null) => sumOf(rows.map((r) => pick(r.m)));
  const memUsed = sumM((m) => m.memUsed);
  const memTotal = sumM((m) => m.memTotal);

  function toggleSort(key: SortKey) {
    setSort((raw) => {
      const s = validNodeSort(raw);
      return s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" };
    });
  }

  const head = (key: SortKey, label: string) => (
    <button type="button" className="th-sort" onClick={() => toggleSort(key)}>
      {label}
      {sort.key === key ? (sort.dir === "asc" ? " ↑" : " ↓") : null}
    </button>
  );

  const columns: Column<Row>[] = [
    {
      key: "name",
      title: head("name", "节点"),
      priority: 1,
      render: ({ node }) => (
        <>
          <span className="node-name">{node.name}</span>
          <span className="muted node-sub">{node.public_url || "未配置公开地址"}</span>
        </>
      ),
    },
    {
      key: "status",
      title: head("status", "状态"),
      priority: 1,
      render: ({ node, m }) => {
        const info = nodeStatusInfo(node.status);
        return (
          <span className="node-status">
            <StatusMark tone={info.tone}>{info.text}</StatusMark>
            {m.stale && (
              <span title="超过 30 秒没更新，点「立即采集全部节点」重新拉取">
                <StatusMark tone="warn">快照已过期</StatusMark>
              </span>
            )}
            {m.error && <StatusMark tone="off">{`采集失败：${m.error.slice(0, 40)}`}</StatusMark>}
          </span>
        );
      },
    },
    {
      key: "cpu",
      title: head("cpu", "CPU"),
      priority: 2,
      render: ({ m }) => usageCell(m.cpu),
    },
    {
      key: "memory",
      title: head("memory", "内存"),
      priority: 2,
      render: ({ m }) =>
        usageCell(m.mem, m.memUsed != null && m.memTotal != null ? `${fmtBytes(m.memUsed)} / ${fmtBytes(m.memTotal)}` : undefined),
    },
    {
      key: "disk",
      title: head("disk", "磁盘"),
      priority: 2,
      render: ({ m }) =>
        usageCell(m.disk, m.diskUsed != null && m.diskTotal != null ? `${fmtBytes(m.diskUsed)} / ${fmtBytes(m.diskTotal)}` : undefined),
    },
    {
      key: "users",
      title: head("users", "账号"),
      align: "right",
      priority: 3,
      render: ({ m }) => m.users ?? "—",
    },
    {
      key: "sessions",
      title: head("sessions", "会话"),
      align: "right",
      priority: 3,
      render: ({ m }) => m.sessions ?? "—",
    },
    {
      key: "heartbeat",
      title: head("heartbeat", "最后心跳"),
      priority: 3,
      render: ({ node }) => <RelTime value={node.last_heartbeat_at} />,
    },
    {
      key: "versions",
      title: "引擎版本",
      priority: 4,
      render: ({ node }) => {
        const v = board.versions?.[node.id];
        // 读取失败才用状态形状；可更新只是次要文字，写出目标版本。
        if (v?.error) return <StatusMark tone="bad">版本读取失败</StatusMark>;
        return (
          <span className="node-versions">
            {ENGINES.map((e) => {
              const ver = v?.[e];
              const target = board.latest[e];
              return (
                <span key={e} className="node-version">
                  <span className="muted">{`${ENGINE_SHORT[e]} 版本`}</span>{" "}
                  <span className="mono">{ver || "—"}</span>
                  {hasUpdate(ver, target) && <span className="muted">{` · 可更新到 ${target}`}</span>}
                </span>
              );
            })}
          </span>
        );
      },
    },
  ];

  const readout = (
    <ReadingLine
      items={[
        { key: "online", label: "在线节点", value: nodes.length ? `${online}/${nodes.length}` : "—" },
        { key: "users", label: "账号", value: sumM((m) => m.users) ?? "—" },
        { key: "sessions", label: "活动会话", value: sumM((m) => m.sessions) ?? "—" },
        { key: "processes", label: "Agent 进程", value: sumM((m) => m.processes) ?? "—" },
        {
          key: "memory",
          label: "内存合计",
          value:
            memUsed == null ? (
              "不可用"
            ) : (
              <>
                {fmtBytes(memUsed)}
                <span className="node-note">{`共 ${fmtBytes(memTotal)}`}</span>
              </>
            ),
        },
      ]}
    />
  );

  const statusText = paused ? "已暂停" : reading ? "更新中" : "自动更新";

  function closeCreate() {
    if (creating) return;
    setCreateOpen(false);
    setCreateErr(null);
  }

  async function submitCreate(e: FormEvent) {
    e.preventDefault();
    const n = name.trim();
    const u = publicUrl.trim();
    if (!n || !u) return;
    setCreating(true);
    setCreateErr(null);
    try {
      const res = await createNode(token, { name: n, public_url: u });
      setCreateOpen(false);
      setName("");
      setPublicUrl("");
      setSecret(res.credential);
      void run(false);
    } catch (err) {
      // 失败保留弹窗与已输入内容，错误写在弹窗里。
      setCreateErr(friendlyError(err));
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="node-page">
      <PageHeader
        title="节点"
        count={board.nodes ? nodes.length : undefined}
        readout={readout}
        actions={
          <>
            <button
              type="button"
              className="btn"
              disabled={reading !== null}
              onClick={() => void run(true)}
            >
              {reading === "full" ? "采集中…" : "立即采集全部节点"}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setCreateOpen(true)}>
              新建节点
            </button>
          </>
        }
      />

      {pageErr ? <ErrorBar error={new Error(`资源更新失败：${friendlyError(pageErr)}`)} onRetry={() => void run(true)} /> : null}

      <RegistrationList token={token} regs={board.regs} onChanged={() => void run(false)} />

      <div className="node-toolbar">
        <input
          className="input node-search"
          placeholder="搜索节点名或地址"
          aria-label="搜索节点"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <span className="muted">
          {needle ? `共 ${nodes.length} 台 · 匹配 ${shown.length} 台` : `共 ${nodes.length} 台`}
        </span>
        <span className="node-refresh">
          <span className="muted">{`${statusText}${board.updatedAt ? ` · ${hhmmss(board.updatedAt)}` : ""}`}</span>
          <button type="button" className="btn btn-ghost" onClick={() => setPaused((p) => !p)}>
            {paused ? "继续自动更新" : "暂停自动更新"}
          </button>
        </span>
      </div>

      {(board.nodes || !pageErr) && (
        <Table<Row>
          label="节点列表"
          columns={columns}
          rows={board.nodes ? shown : undefined}
          rowKey={({ node }) => node.id}
          onRowClick={({ node }) => navigate(`/nodes/${node.id}`)}
          loading={!board.nodes}
          emptyText={nodes.length === 0 ? "尚未注册 Execution Node" : "没有匹配的节点"}
        />
      )}
      {board.nodes && nodes.length === 0 && (
        <div className="node-empty-action">
          <button type="button" className="btn btn-primary" onClick={() => setCreateOpen(true)}>
            新建节点
          </button>
        </div>
      )}

      <Modal
        open={createOpen}
        title="新建节点"
        onClose={closeCreate}
        busy={creating}
        footer={
          <>
            <button type="button" className="btn" onClick={closeCreate} disabled={creating}>
              取消
            </button>
            <button
              type="submit"
              form="node-create-form"
              className="btn btn-primary"
              disabled={creating || !name.trim() || !publicUrl.trim()}
            >
              {creating ? "创建中…" : "创建节点"}
            </button>
          </>
        }
      >
        <form id="node-create-form" className="node-form" onSubmit={submitCreate}>
          {createErr && <p className="tone-bad node-form-error">{createErr}</p>}
          <label className="node-form-field">
            <span>节点名称</span>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="node-form-field">
            <span>公开地址</span>
            <input
              className="input"
              placeholder="https://node.example.com"
              value={publicUrl}
              onChange={(e) => setPublicUrl(e.target.value)}
            />
          </label>
        </form>
      </Modal>

      <OneTimeSecret
        open={!!secret}
        title="节点创建成功"
        secret={secret ?? ""}
        hint="凭证只显示这一次，请立即复制到执行节点。"
        onSaved={() => setSecret(null)}
      />
    </div>
  );
}
