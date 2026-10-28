import { ReactNode, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { OperatorResourceDetails, bytes, count, daemonTone, diskText, engineSplit, percent, pick, time, type UserResource } from "../../components/nodeResources";
import { Card, EmptyState, RelTime, downloadCsv, usePersistedState } from "../../components/ui";
import { IconChevron, IconDownload, IconSearch } from "../../icons";

type SortKey = "name" | "cpu" | "memory" | "processes" | "sessions" | "disk" | "daemon" | "activity";
const SORT_LABEL: Array<[SortKey, string]> = [["name", "账号"], ["daemon", "daemon"], ["cpu", "CPU"], ["memory", "内存（PSS）"], ["processes", "进程"], ["sessions", "会话"], ["disk", "磁盘 / 配额"], ["activity", "最近活动"]];

function sortValue(user: UserResource, key: SortKey): string | number {
  switch (key) {
    case "name": return user.name.toLocaleLowerCase();
    case "cpu": return user.cpu ?? -1;
    case "memory": return user.memory ?? -1;
    case "processes": return user.processes ?? -1;
    case "sessions": return user.sessionCount ?? user.sessions.length;
    case "disk": return user.diskUsed ?? user.diskPercent ?? -1;
    case "daemon": return user.daemonsRunning;
    default: return user.activity ? new Date(user.activity).getTime() || 0 : 0;
  }
}

/** 逐账号资源表：搜索、排序、展开工作区明细、导出 CSV。 */
export default function AccountsTab({ users, nodeName, collecting, onCollect }: { users: UserResource[]; nodeName: string; collecting: boolean; onCollect: () => void }) {
  const [sort, setSort] = usePersistedState<{ key: SortKey; dir: "asc" | "desc" }>("node-accounts:sort", { key: "cpu", dir: "desc" });
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const query = filter.trim().toLowerCase();
  const sorted = useMemo(() => {
    const base = query ? users.filter((user) => user.name.toLowerCase().includes(query) || user.id.toLowerCase().includes(query)) : users;
    return [...base].sort((a, b) => {
      const left = sortValue(a, sort.key), right = sortValue(b, sort.key);
      const result = typeof left === "string" ? left.localeCompare(String(right), "zh-CN") : Number(left) - Number(right);
      return sort.dir === "asc" ? result : -result;
    });
  }, [users, sort, query]);
  const toggle = (id: string) => setExpanded((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const head = (key: SortKey, label: string) => <button type="button" className="sortb" onClick={() => setSort({ key, dir: sort.key === key && sort.dir === "desc" ? "asc" : "desc" })}>{label}{sort.key === key ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}</button>;
  const allOpen = sorted.length > 0 && sorted.every((user) => expanded.has(user.id));
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const exportAccounts = () => downloadCsv(`${nodeName}-账号资源-${stamp}`,
    ["账号", "Claude daemon", "Codex daemon", "CPU %", "内存 PSS (字节)", "进程", "会话", "磁盘占用 (字节)", "磁盘配额 (字节)", "最近活动"],
    sorted.map((user) => [user.name, user.engines[0]?.daemon, user.engines[1]?.daemon, user.cpu?.toFixed(1), user.memory, user.processes, user.sessionCount, user.diskUsed, user.diskLimit, time(user.activity)]));
  const exportWorkspaces = () => downloadCsv(`${nodeName}-工作区磁盘-${stamp}`,
    ["账号", "工作区", "路径", "磁盘占用 (字节)"],
    sorted.flatMap((user) => user.workspaces.map((item) => [user.name, pick(item, "name"), pick(item, "path"), pick(item, "usage_bytes")])));

  return <div className="nw-tab">
    <div className="nw-bar">
      <div className="input nw-bar-search"><IconSearch className="ic" /><input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="搜索账号" aria-label="搜索账号" /></div>
      <span className="nw-sub">{query ? `${sorted.length} / ${users.length}` : users.length} 个账号 · 点表头排序</span>
      <span className="sp" />
      <button type="button" className="secondary sm" onClick={() => setExpanded(allOpen ? new Set() : new Set(sorted.map((user) => user.id)))} disabled={!sorted.length}>{allOpen ? "全部收起" : "全部展开"}</button>
      <button type="button" className="secondary sm" onClick={exportAccounts} disabled={!sorted.length}><IconDownload />导出账号 CSV</button>
      <button type="button" className="secondary sm" onClick={exportWorkspaces} disabled={!sorted.some((user) => user.workspaces.length)}><IconDownload />导出工作区 CSV</button>
      <button type="button" className="secondary sm" onClick={onCollect} disabled={collecting}>{collecting ? "采集中…" : "立即采集"}</button>
    </div>
    <Card pad={false} className="nw-acc">
      <div className="gr th">{SORT_LABEL.map(([key, label]) => <span key={key}>{head(key, label)}</span>)}<span /></div>
      {sorted.flatMap((user): ReactNode[] => {
        const open = expanded.has(user.id);
        return [
          <div className="gr" key={user.id}>
            <span className="name"><Link className="link" to={`/operators/${encodeURIComponent(user.id)}`}>{user.name}</Link></span>
            <span className="dm">{user.engines.map((item) => <span className={`badge ${daemonTone(item.daemon)}`} key={item.key} title={`${item.label} daemon ${item.daemon}`}>{item.label} {item.daemon}</span>)}</span>
            <span className="c" title={engineSplit(user, (item) => item.cpu, percent)}>{percent(user.cpu)}</span>
            <span className="c" title={engineSplit(user, (item) => item.memory, bytes)}>{bytes(user.memory)}</span>
            <span className="c" title={engineSplit(user, (item) => item.processes, count)}>{count(user.processes)}</span>
            <span className="c">{user.sessionCount === null ? "不可用" : count(user.sessionCount)}</span>
            <span className="c">{diskText(user)}</span>
            <span className="c"><RelTime value={user.activity} /></span>
            <button type="button" className="tg" aria-expanded={open} onClick={() => toggle(user.id)}>{open ? "收起" : "明细"}<IconChevron className={open ? "open" : undefined} /></button>
          </div>,
          ...(open ? [<div className="gr detail" key={`${user.id}:detail`}><OperatorResourceDetails user={user} /></div>] : []),
        ];
      })}
      {!users.length && <EmptyState>快照中暂无账号资源数据</EmptyState>}
      {!!users.length && !sorted.length && <EmptyState>没有匹配的账号</EmptyState>}
    </Card>
  </div>;
}
