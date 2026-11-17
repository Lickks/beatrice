import { useState } from "react";
import type { NodeRegistration } from "../../api";
import { RelTime, Section, StatusDot } from "../../components/ui";

/** 待批准的节点注册申请：一行一条，可改名后批准或拒绝。没有申请时不渲染。 */
export default function NodeRegistrations({
  registrations, busyId, onDecide,
}: {
  registrations: NodeRegistration[];
  busyId: string;
  onDecide: (entry: NodeRegistration, approve: boolean, name: string) => void;
}) {
  const [names, setNames] = useState<Record<string, string>>({});
  if (!registrations.length) return null;
  return <Section title={`待批准的注册申请 ${registrations.length}`} desc="节点服务首次报到后在这里等待批准，批准后才能使用" flush>
    {registrations.map((entry) => {
      const name = names[entry.node_id] ?? entry.name;
      const busy = busyId === entry.node_id;
      return <div className="nw-reg" key={entry.node_id}>
        <div className="nw-reg-name">
          <StatusDot tone="warn" />
          <input value={name} aria-label="节点名称" maxLength={128} disabled={busy} onChange={(event) => setNames((current) => ({ ...current, [entry.node_id]: event.target.value }))} />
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
  </Section>;
}
