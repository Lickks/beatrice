import { useMemo } from "react";
import { bytes, dotTone } from "../../components/nodeResources";
import { nodeStatus } from "../../components/NodeSelect";
import { Card, EmptyState, Meter, RelTime, StatusDot, usePersistedState } from "../../components/ui";
import { IconPlus } from "../../icons";
import { cpuOf, nodeCounts, ratio, snapshotStale, system, type NodeRow, type Versions } from "./shared";

type SortKey = "name" | "status" | "cpu" | "memory" | "disk" | "users" | "sessions" | "heartbeat";
const COLUMNS: Array<{ key: SortKey; label: string; right?: boolean }> = [
  { key: "name", label: "节点" }, { key: "status", label: "状态" }, { key: "cpu", label: "CPU" }, { key: "memory", label: "内存" },
  { key: "disk", label: "磁盘" }, { key: "users", label: "账号", right: true }, { key: "sessions", label: "会话", right: true }, { key: "heartbeat", label: "最后心跳" },
];

function Usage({ value, title }: { value: number | null; title?: string }) {
  return value === null ? <span className="faint">不可用</span> : <span title={title || undefined}><Meter value={value} /></span>;
}

/** 没选节点时右侧显示：全部节点一张对比表，点行进入详情。 */
export default function NodeOverview({
  rows, latest, versions, loading, onSelect, onCreate,
}: {
  rows: NodeRow[]; latest: Record<string, string>; versions: Versions; loading: boolean; onSelect: (id: string) => void; onCreate: () => void;
}) {
  const [sort, setSort] = usePersistedState<{ key: SortKey; dir: "asc" | "desc" }>("nodes:sort", { key: "name", dir: "asc" });
  const data = useMemo(() => rows.map((row) => {
    const host = system(row); const counts = nodeCounts(row);
    return { row, status: nodeStatus(row.node), host, counts, mem: ratio(host, "memory"), disk: ratio(host, "disk"), cpu: cpuOf(host) };
  }), [rows]);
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
    return [...data].sort((a, b) => {
      const left = value(a), right = value(b);
      const result = typeof left === "string" ? left.localeCompare(String(right), "zh-CN") : Number(left) - Number(right);
      return sort.dir === "asc" ? result : -result;
    });
  }, [data, sort]);
  const totals = useMemo(() => data.reduce((acc, item) => ({
    online: acc.online + (item.status.tone === "ok" ? 1 : 0), users: acc.users + item.counts.users, sessions: acc.sessions + item.counts.sessions, processes: acc.processes + item.counts.processes,
    memUsed: acc.memUsed + (item.mem.used ?? 0), memTotal: acc.memTotal + (item.mem.total ?? 0),
  }), { online: 0, users: 0, sessions: 0, processes: 0, memUsed: 0, memTotal: 0 }), [data]);
  const attention = data.filter((item) => item.status.tone !== "ok" || !!item.row.error);
  const head = (column: (typeof COLUMNS)[number]) => <button type="button" className="sortb" onClick={() => setSort({ key: column.key, dir: sort.key === column.key && sort.dir === "asc" ? "desc" : "asc" })}>
    {column.label}{sort.key === column.key ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}
  </button>;
  const engineCell = (nodeId: string, engine: "claude" | "codex", name: string) => {
    const installed = versions[nodeId]?.[engine];
    const stale = !!installed && !!latest[engine] && installed !== latest[engine];
    return <span className="nw-ver">{name} <span className="mono">{installed || "—"}</span>{stale && <span className="nw-upd">可更新</span>}</span>;
  };

  if (!rows.length) {
    return <Card><EmptyState loading={loading}>
      <p>尚未注册 Execution Node</p>
      <button type="button" onClick={onCreate}><IconPlus />新建节点</button>
    </EmptyState></Card>;
  }
  return <>
    <Card pad={false} className="nw-stats">
      <div><span>在线节点</span><b>{totals.online}<small> / {rows.length}</small></b></div>
      <div><span>账号</span><b>{totals.users}</b></div>
      <div><span>活动会话</span><b>{totals.sessions}</b></div>
      <div><span>Agent 进程</span><b>{totals.processes}</b></div>
      <div><span>内存合计</span><b className="sm">{totals.memTotal ? `${bytes(totals.memUsed)} / ${bytes(totals.memTotal)}` : "不可用"}</b></div>
    </Card>
    <Card pad={false}>
      <div className="nw-table-wrap">
        <table className="nw-table">
          <thead><tr>{COLUMNS.map((column) => <th key={column.key} className={column.right ? "r" : undefined}>{head(column)}</th>)}<th>引擎版本</th></tr></thead>
          <tbody>
            {sorted.map(({ row, status, cpu, mem, disk, counts }) => <tr key={row.node.id} className={`clickable${status.tone === "ok" ? "" : " off"}`} onClick={() => onSelect(row.node.id)}>
              <td><b className="nw-tname">{row.node.name}</b><div className="nw-taddr mono">{row.node.public_url || "未配置公开地址"}</div></td>
              <td>
                <StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot>
                {snapshotStale(row) && <div className="nw-sub" title="超过 30 秒没更新，点页头「立即采集」重新拉取">快照已过期</div>}
                {row.error && <div className="nw-sub bad" title={row.error}>采集失败：{row.error.slice(0, 40)}</div>}
              </td>
              <td><Usage value={cpu} /></td>
              <td><Usage value={mem.value} title={mem.text} /></td>
              <td><Usage value={disk.value} title={disk.text} /></td>
              <td className="r num">{counts.users}</td>
              <td className="r num">{counts.sessions}</td>
              <td><RelTime value={row.node.last_heartbeat_at} /></td>
              <td>{engineCell(row.node.id, "claude", "Claude")}<br />{engineCell(row.node.id, "codex", "Codex")}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </Card>
    {attention.length > 0 && <p className="nw-sub">{attention.map((item) => item.row.node.name).join("、")} 离线或采集失败，点对应行看详情。</p>}
    <p className="nw-sub">点表头排序，点行查看节点详情。</p>
  </>;
}
