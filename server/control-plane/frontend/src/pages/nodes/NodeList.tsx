import { useState } from "react";
import type { NodeRegistration } from "../../api";
import { dotTone } from "../../components/nodeResources";
import { nodeStatus } from "../../components/NodeSelect";
import { Copyable, EmptyState, Meter, RelTime, StatusDot } from "../../components/ui";
import { IconSearch } from "../../icons";
import { cpuOf, ratio, system, type NodeRow, type Versions } from "./shared";

function MiniMeter({ label, value, title }: { label: string; value: number | null; title?: string }) {
  return <span className="nw-mini" title={title}>
    <em>{label}</em>
    {value === null ? <span className="faint">—</span> : <Meter value={value} label="" />}
  </span>;
}

/** 左侧节点栏：待审批分组在最上面，下面一行一台节点。 */
export default function NodeList({
  rows, registrations, selectedId, loading, busyId, latest, versions, filter, onFilter, onSelect, onDecide,
}: {
  rows: NodeRow[];
  registrations: NodeRegistration[];
  selectedId: string;
  loading: boolean;
  busyId: string;
  latest: Record<string, string>;
  versions: Versions;
  filter: string;
  onFilter: (value: string) => void;
  onSelect: (id: string) => void;
  onDecide: (entry: NodeRegistration, approve: boolean, name: string) => void;
}) {
  const [names, setNames] = useState<Record<string, string>>({});
  const query = filter.trim().toLowerCase();
  const shown = query ? rows.filter((row) => `${row.node.name} ${row.node.public_url || ""} ${row.node.id}`.toLowerCase().includes(query)) : rows;
  return <aside className="nw-list" aria-label="节点列表">
    <div className="nw-search input">
      <IconSearch className="ic" />
      <input value={filter} onChange={(event) => onFilter(event.target.value)} placeholder="搜索节点名或地址" aria-label="搜索节点" />
    </div>

    {registrations.length > 0 && <section className="card nw-pending">
      <h3>待审批 {registrations.length}</h3>
      {registrations.map((entry) => {
        const name = names[entry.node_id] ?? entry.name;
        const busy = busyId === entry.node_id;
        return <div className="nw-reg" key={entry.node_id}>
          <div className="nw-reg-name">
            <StatusDot tone="warn" />
            <input value={name} aria-label="节点名称" disabled={busy} onChange={(event) => setNames((current) => ({ ...current, [entry.node_id]: event.target.value }))} />
          </div>
          <div className="nw-reg-meta">
            <span className="mono">{entry.public_url || "无地址"}</span>
            <span>{entry.source_ip || "来源不可用"} · 首次报到 <RelTime value={entry.first_seen_at} /> · 报到 {entry.attempts} 次</span>
            <span className="mono faint" title="节点 ID">{entry.node_id}</span>
          </div>
          {entry.reason === "credential_mismatch" && <span className="badge warn">凭证与现有记录不符</span>}
          <div className="nw-reg-acts">
            <button type="button" className="secondary sm" disabled={busy} onClick={() => onDecide(entry, false, name)}>拒绝</button>
            <button type="button" className="sm" disabled={busy || !name.trim()} onClick={() => onDecide(entry, true, name)}>{busy ? "处理中…" : "批准"}</button>
          </div>
        </div>;
      })}
    </section>}

    <section className="nw-items">
      {registrations.length > 0 && <h3>节点 {rows.length}</h3>}
      {shown.map((row) => {
        const status = nodeStatus(row.node);
        const host = system(row);
        const installed = versions[row.node.id];
        const outdated = (["claude", "codex"] as const).some((engine) => !!installed?.[engine] && !!latest[engine] && installed[engine] !== latest[engine]);
        return <div
          key={row.node.id}
          role="button"
          tabIndex={0}
          className={`nw-item${row.node.id === selectedId ? " on" : ""}${status.tone === "ok" ? "" : " off"}`}
          aria-current={row.node.id === selectedId ? "true" : undefined}
          onClick={() => onSelect(row.node.id)}
          onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect(row.node.id); } }}
        >
          <div className="nw-item-top">
            <span title={status.label}><StatusDot tone={dotTone(status.tone)} /></span>
            <b>{row.node.name}</b>
          </div>
          <div className="nw-item-sub">
            {row.node.public_url ? <Copyable text={row.node.public_url}>{row.node.public_url}</Copyable> : <span className="faint">未配置公开地址</span>}
            {status.tone !== "ok" ? <span>{status.label}</span> : outdated ? <span className="nw-upd" title="有引擎可更新">可更新</span> : null}
          </div>
          <div className="nw-item-meters">
            <MiniMeter label="CPU" value={cpuOf(host)} />
            <MiniMeter label="内存" value={ratio(host, "memory").value} title={ratio(host, "memory").text || undefined} />
          </div>
          {row.error && <div className="nw-item-err" title={row.error}>采集失败：{row.error.slice(0, 48)}</div>}
        </div>;
      })}
      {!rows.length && <EmptyState loading={loading}>尚未注册 Execution Node</EmptyState>}
      {!!rows.length && !shown.length && <EmptyState>没有匹配的节点</EmptyState>}
    </section>
  </aside>;
}
