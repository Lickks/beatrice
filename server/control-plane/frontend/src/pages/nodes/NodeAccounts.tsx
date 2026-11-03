// 节点详情「账号」分区：节点快照里每个账号的资源占用与守护进程状态（字段见 contract.md）。
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { listOperators, type AdminData, type EngineKey } from "../../api";
import { useAuth } from "../../auth";
import { fmtPercent } from "../../format";
import { RelTime, StatusMark, Table, usePersistedState } from "../../ui";
import type { Column } from "../../ui";
import {
  ENGINES,
  ENGINE_SHORT,
  fmtBytes,
  liveOf,
  num,
  operatorsOf,
  type Snap,
} from "./nodeData";

type AcctSortKey = "name" | "cpu" | "memory" | "processes" | "sessions" | "disk";
type AcctSort = { key: AcctSortKey; dir: "asc" | "desc" };

const ACCT_DEFAULT: AcctSort = { key: "cpu", dir: "desc" };
const ACCT_KEYS: AcctSortKey[] = ["name", "cpu", "memory", "processes", "sessions", "disk"];

/** 浏览器里存的排序可能是旧版本的 key（如 daemon、activity），不认识就用默认。 */
function validAcctSort(v: unknown): AcctSort {
  const o = v as Partial<AcctSort> | null;
  const ok = !!o && ACCT_KEYS.includes(o.key as AcctSortKey) && (o.dir === "asc" || o.dir === "desc");
  return ok ? (o as AcctSort) : ACCT_DEFAULT;
}

type Workspace = { name: string; path: string; bytes: number | null };

type AcctRow = {
  id: string;
  title: string;
  sub: string;
  search: string;
  daemon: Record<EngineKey, boolean>;
  cpu: number | null;
  cpuBy: Record<EngineKey, number | null>;
  mem: number | null;
  memBy: Record<EngineKey, number | null>;
  processes: number | null;
  sessions: number | null;
  diskUsed: number | null;
  diskQuota: number | null;
  quotaEnabled: boolean;
  workspaces: Workspace[];
  activity: string | null;
};

/** 账号列表里补全的员工 / 空间文字（来自账号接口，快照里没有）。 */
type OperatorInfo = { employee: string | null; space: string | null; search: string };

function engineOf(op: AdminData, e: EngineKey): AdminData {
  return (op[e] ?? {}) as AdminData;
}

/** 两个引擎的同名数字：任一为 null 时对应引擎按 null，合计只在两边都有值时给出。 */
function byEngine(op: AdminData, key: string): { total: number | null; by: Record<EngineKey, number | null> } {
  const by = { claude: num(engineOf(op, "claude")[key]), codex: num(engineOf(op, "codex")[key]) };
  const total = by.claude == null && by.codex == null ? null : (by.claude ?? 0) + (by.codex ?? 0);
  return { total, by };
}

function hasPid(eng: AdminData): boolean {
  return eng.daemon_pid != null && eng.daemon_pid !== "";
}

function readRows(snap: Snap | undefined, info: Map<string, OperatorInfo>): AcctRow[] {
  return operatorsOf(snap).map((op) => {
    const id = String(op.operator_id ?? "");
    const login = String(op.name ?? "");
    const display = String(op.display_name || op.name || id);
    const extra = info.get(id);
    const cpu = byEngine(op, "cpu_percent");
    const mem = byEngine(op, "rss_bytes");
    const procs = byEngine(op, "process_count");
    const sessions = ENGINES.map((e) => liveOf(op, e));
    const sessionTotal = sessions.every((s) => s.available) ? sessions.reduce((a, s) => a + (s.count ?? 0), 0) : null;
    const dk = (op.disk ?? {}) as AdminData;
    const workspaces = Array.isArray(dk.workspaces)
      ? (dk.workspaces as AdminData[]).map((w) => ({
          name: String(w.name ?? ""),
          path: String(w.path ?? ""),
          bytes: num(w.usage_bytes),
        }))
      : [];
    return {
      id,
      // 数字员工显示员工名与空间，真人显示显示名（登录名放副行）。
      title: extra?.employee ?? display,
      sub: extra?.space ?? login,
      search: [display, login, id, extra?.search ?? ""].join(" ").toLowerCase(),
      daemon: { claude: hasPid(engineOf(op, "claude")), codex: hasPid(engineOf(op, "codex")) },
      cpu: cpu.total,
      cpuBy: cpu.by,
      mem: mem.total,
      memBy: mem.by,
      processes: procs.total,
      sessions: sessionTotal,
      diskUsed: num(dk.total_usage_bytes),
      diskQuota: num(dk.quota_bytes),
      quotaEnabled: dk.quota_enabled === true,
      workspaces,
      activity: typeof op.last_activity_at === "string" ? op.last_activity_at : null,
    };
  });
}

function sortValue(r: AcctRow, key: AcctSortKey): number | string {
  switch (key) {
    case "name":
      return r.title;
    case "cpu":
      return r.cpu ?? -Infinity;
    case "memory":
      return r.mem ?? -Infinity;
    case "processes":
      return r.processes ?? -Infinity;
    case "sessions":
      return r.sessions ?? -Infinity;
    case "disk":
      return r.diskUsed ?? -Infinity;
  }
}

function compare(a: AcctRow, b: AcctRow, sort: AcctSort): number {
  const x = sortValue(a, sort.key);
  const y = sortValue(b, sort.key);
  let c: number;
  if (typeof x === "string" && typeof y === "string") c = x.localeCompare(y, "zh-CN");
  else c = (x as number) < (y as number) ? -1 : (x as number) > (y as number) ? 1 : 0;
  return sort.dir === "asc" ? c : -c;
}

function breakdown(by: Record<EngineKey, number | null>, fmt: (v: number) => string): string {
  return ENGINES.map((e) => `${ENGINE_SHORT[e]} ${by[e] == null ? "不可用" : fmt(by[e] as number)}`).join(" · ");
}

export function AccountsPanel({ snap }: { snap: Snap | undefined }) {
  const token = useAuth().token ?? "";
  const [stored, setSort] = usePersistedState<AcctSort>("node-accounts:sort", ACCT_DEFAULT);
  const sort = validAcctSort(stored);
  const [q, setQ] = useState("");
  const [info, setInfo] = useState<Map<string, OperatorInfo>>(new Map());

  // 员工名、空间名不在节点快照里，从账号列表补全（搜索与显示用）。
  useEffect(() => {
    let alive = true;
    listOperators(token)
      .then((ops) => {
        if (!alive) return;
        const next = new Map<string, OperatorInfo>();
        for (const o of ops) {
          const spaces = (o.team?.spaces ?? []).map((s) => s.name);
          const employees = (o.team?.employees ?? []).map((e) => e.name);
          next.set(o.id, {
            employee: o.employee?.name ?? null,
            space: o.employee?.space_name ?? null,
            search: [
              o.display_name ?? "",
              o.username,
              o.employee?.name ?? "",
              o.employee?.space_name ?? "",
              ...spaces,
              ...employees,
            ]
              .join(" ")
              .toLowerCase(),
          });
        }
        setInfo(next);
      })
      .catch(() => {
        /* 补全失败只缺员工名与空间名，快照列表照常显示 */
      });
    return () => {
      alive = false;
    };
  }, [token]);

  const all = readRows(snap, info);
  const needle = q.trim().toLowerCase();
  const shown = all
    .filter((r) => !needle || r.search.includes(needle))
    .sort((a, b) => compare(a, b, sort));

  function toggle(key: AcctSortKey) {
    setSort((raw) => {
      const s = validAcctSort(raw);
      return s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: "desc" };
    });
  }
  const head = (key: AcctSortKey, label: string) => (
    <button type="button" className="th-sort" onClick={() => toggle(key)}>
      {label}
      {sort.key === key ? (sort.dir === "asc" ? " ↑" : " ↓") : null}
    </button>
  );

  const columns: Column<AcctRow>[] = [
    {
      key: "name",
      title: head("name", "账号"),
      priority: 1,
      render: (r) => (
        <>
          <Link to={`/operators/${r.id}`}>{r.title}</Link>
          {r.sub && <span className="mono muted node-sub">{r.sub}</span>}
        </>
      ),
    },
    {
      key: "daemon",
      title: "守护进程",
      priority: 2,
      render: (r) => (
        <span className="node-daemons">
          {ENGINES.map((e) => {
            const running = r.daemon[e];
            return (
              <span key={e} title={`${ENGINE_SHORT[e]} 守护进程：${running ? "运行中" : "已停止"}`}>
                <StatusMark tone={running ? "ok" : "off"}>{`${ENGINE_SHORT[e]} ${running ? "运行中" : "已停止"}`}</StatusMark>
              </span>
            );
          })}
        </span>
      ),
    },
    {
      key: "cpu",
      title: head("cpu", "CPU"),
      priority: 2,
      render: (r) => (
        <span title={breakdown(r.cpuBy, (v) => fmtPercent(v))}>{r.cpu == null ? "不可用" : fmtPercent(r.cpu)}</span>
      ),
    },
    {
      key: "memory",
      title: head("memory", "内存"),
      priority: 2,
      render: (r) => (
        <span title={breakdown(r.memBy, (v) => fmtBytes(v))}>{r.mem == null ? "不可用" : fmtBytes(r.mem)}</span>
      ),
    },
    { key: "processes", title: head("processes", "进程"), align: "right", priority: 3, render: (r) => r.processes ?? "不可用" },
    {
      key: "sessions",
      title: head("sessions", "会话"),
      align: "right",
      priority: 3,
      render: (r) => (r.sessions == null ? "不可用" : r.sessions),
    },
    {
      key: "disk",
      title: head("disk", "磁盘 / 配额"),
      priority: 3,
      render: (r) => {
        const names = r.workspaces.map((w) => `${w.name} · ${w.path} · ${fmtBytes(w.bytes)}`).join("\n");
        const quota = r.quotaEnabled && r.diskQuota != null ? fmtBytes(r.diskQuota) : "不限";
        const text = r.diskUsed == null ? "不可用" : `${fmtBytes(r.diskUsed)} / ${quota}`;
        return <span title={names || undefined}>{text}</span>;
      },
    },
    {
      key: "activity",
      title: "最近活动",
      priority: 4,
      render: (r) => <RelTime value={r.activity} />,
    },
  ];

  const empty = all.length === 0 ? "快照中暂无账号资源数据" : "没有匹配的账号";

  return (
    <div className="node-accounts">
      <div className="node-toolbar">
        <input
          className="input node-search"
          placeholder="搜索账号"
          aria-label="搜索账号"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <span className="muted">{needle ? `${shown.length} / ${all.length} 个匹配` : `共 ${all.length} 个`}</span>
      </div>
      <Table<AcctRow>
        label="节点账号列表"
        columns={columns}
        rows={snap?.data ? shown : undefined}
        rowKey={(r) => r.id}
        loading={!snap}
        emptyText={empty}
      />
    </div>
  );
}
