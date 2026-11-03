import { useMemo, useState } from "react";
import type { NodeRegistration } from "../../api";
import { bytes, dotTone } from "../../components/nodeResources";
import { nodeStatus } from "../../components/NodeSelect";
import { EmptyState, Meter, RelTime, Stat, Stats, StatusDot, Toolbar, usePersistedState } from "../../components/ui";
import { IconPlus, IconSearch } from "../../icons";
import NodeRegistrations from "./NodeRegistrations";
import { cpuOf, nodeCounts, ratio, snapshotStale, system, type NodeRow, type Versions } from "./shared";

type SortKey = "name" | "status" | "cpu" | "memory" | "disk" | "users" | "sessions" | "heartbeat";
const COLUMNS: Array<{ key: SortKey; label: string; right?: boolean }> = [
  { key: "name", label: "节点" }, { key: "status", label: "状态" }, { key: "cpu", label: "CPU" }, { key: "memory", label: "内存" },
  { key: "disk", label: "磁盘" }, { key: "users", label: "账号", right: true }, { key: "sessions", label: "会话", right: true }, { key: "heartbeat", label: "最后心跳" },
];

function Usage({ value, title }: { value: number | null; title?: string }) {
  return value === null ? <span className="faint">不可用</span> : <span title={title || undefined}><Meter value={value} fill /></span>;
}

/** 节点列表页正文：关键数字 → 待批准申请 → 搜索 → 满宽节点表（点表头排序，点行进详情）。 */
export default function NodeOverview({
  rows, registrations, latest, versions, loading, busyId, onSelect, onCreate, onDecide,
}: {
  rows: NodeRow[]; registrations: NodeRegistration[]; latest: Record<string, string>; versions: Versions; loading: boolean; busyId: string;
  onSelect: (id: string) => void; onCreate: () => void; onDecide: (entry: NodeRegistration, approve: boolean, name: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const [sort, setSort] = usePersistedState<{ key: SortKey; dir: "asc" | "desc" }>("nodes:sort", { key: "name", dir: "asc" });
  const data = useMemo(() => rows.map((row) => {
    const host = system(row); const counts = nodeCounts(row);
    return { row, status: nodeStatus(row.node), host, counts, mem: ratio(host, "memory"), disk: ratio(host, "disk"), cpu: cpuOf(host) };
  }), [rows]);
  const shown = useMemo(() => {
    const query = filter.trim().toLowerCase();
    return query ? data.filter(({ row }) => `${row.node.name} ${row.node.public_url || ""} ${row.node.id}`.toLowerCase().includes(query)) : data;
  }, [data, filter]);
  const sorted = useMemo(() => {
    const value = (item: (typeof data)[number]): string | number => {
      switch (sort.key) {
        case "name": return item.row.node.name.toLocaleLowerCase();
        case "status": return item.status.tone === "ok" ? 0 : 1;
        case "cpu": return item.cpu ?? -1;
        case "memory": return item.mem.value ?? -1;
        case "disk": return item.disk.value ?? -1;
        case "users": return item.counts.users;
        case "sessions": return item.counts.sessions;
        default: return item.row.node.last_heartbeat_at ? new Date(item.row.node.last_heartbeat_at).getTime() || 0 : 0;
      }
    };
    return [...shown].sort((a, b) => {
      const left = value(a), right = value(b);
      const result = typeof left === "string" ? left.localeCompare(String(right), "zh-CN") : Number(left) - Number(right);
      return sort.dir === "asc" ? result : -result;
    });
  }, [shown, sort]);
  const totals = useMemo(() => data.reduce((acc, item) => ({
    online: acc.online + (item.status.tone === "ok" ? 1 : 0), users: acc.users + item.counts.users, sessions: acc.sessions + item.counts.sessions, processes: acc.processes + item.counts.processes,
    memUsed: acc.memUsed + (item.mem.used ?? 0), memTotal: acc.memTotal + (item.mem.total ?? 0),
  }), { online: 0, users: 0, sessions: 0, processes: 0, memUsed: 0, memTotal: 0 }), [data]);
  const head = (column: (typeof COLUMNS)[number]) => <button type="button" className="sortb" onClick={() => setSort({ key: column.key, dir: sort.key === column.key && sort.dir === "asc" ? "desc" : "asc" })}>
    {column.label}{sort.key === column.key ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}
  </button>;
  const engineCell = (nodeId: string, engine: "claude" | "codex", name: string) => {
    const installed = versions[nodeId]?.[engine];
    const stale = !!installed && !!latest[engine] && installed !== latest[engine];
    return <span className="nw-ver">{name} <span className="mono">{installed || "—"}</span>{stale && <span className="nw-upd">可更新</span>}</span>;
  };

  const stats = <Stats>
    <Stat label="在线节点" value={totals.online} unit={`/ ${rows.length}`} />
    <Stat label="账号" value={totals.users} />
    <Stat label="活动会话" value={totals.sessions} />
    <Stat label="Agent 进程" value={totals.processes} />
    <Stat label="内存合计" value={totals.memTotal ? bytes(totals.memUsed) : "—"} sub={totals.memTotal ? `共 ${bytes(totals.memTotal)}` : "不可用"} />
  </Stats>;
  const registrationBlock = <NodeRegistrations registrations={registrations} busyId={busyId} onDecide={onDecide} />;
  if (!rows.length) {
    return <>
      {registrationBlock}
      <EmptyState loading={loading}>
        <p>尚未注册 Execution Node</p>
        <button type="button" onClick={onCreate}><IconPlus />新建节点</button>
      </EmptyState>
    </>;
  }
  return <>
    {stats}
    {registrationBlock}
    <Toolbar end={<span className="toolbar-count">共 {rows.length} 台{shown.length !== rows.length ? ` · 匹配 ${shown.length} 台` : ""}</span>}>
      <div className="input">
        <IconSearch className="ic" />
        <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="搜索节点名或地址" aria-label="搜索节点" />
      </div>
    </Toolbar>
    <div className="ltable">
      <table>
        <thead><tr>{COLUMNS.map((column) => <th key={column.key} className={column.right ? "r" : undefined}>{head(column)}</th>)}<th>引擎版本</th></tr></thead>
        <tbody>
          {sorted.map(({ row, status, cpu, mem, disk, counts }) => <tr key={row.node.id} className={`clickable${status.tone === "ok" ? "" : " off"}`} onClick={() => onSelect(row.node.id)}>
            <td>
              <div className="cell-main"><b>{row.node.name}</b></div>
              <div className="cell-sub mono">{row.node.public_url || "未配置公开地址"}</div>
            </td>
            <td>
              <StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot>
              {snapshotStale(row) && <div className="nw-sub" title="超过 30 秒没更新，点页头「立即采集」重新拉取">快照已过期</div>}
              {row.error && <div className="nw-sub bad" title={row.error}>采集失败：{row.error.slice(0, 40)}</div>}
            </td>
            <td><Usage value={cpu} /></td>
            <td><Usage value={mem.value} title={mem.text} /></td>
            <td><Usage value={disk.value} title={disk.text} /></td>
            <td className="r">{counts.users}</td>
            <td className="r">{counts.sessions}</td>
            <td><RelTime value={row.node.last_heartbeat_at} /></td>
            <td>{engineCell(row.node.id, "claude", "Claude")}<br />{engineCell(row.node.id, "codex", "Codex")}</td>
          </tr>)}
        </tbody>
      </table>
      {!shown.length && <EmptyState>没有匹配的节点</EmptyState>}
    </div>
  </>;
}
