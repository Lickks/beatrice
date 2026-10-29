// 左侧团队空间列表：搜索、风险标记，顶部是已删空间遗留的数字员工入口。
import { useMemo, useState } from "react";
import type { ControlPlaneOperator, TeamSpaceSummary } from "../../api";
import { EmptyState, StatusDot } from "../../components/ui";
import { IconSearch } from "../../icons";
import Orphans from "./Orphans";
import { hasRisk } from "./teamShared";

export default function SpaceList({
  token,
  spaces,
  orphans,
  selectedId,
  loaded,
  error,
  onSelect,
  onChanged,
}: {
  token: string;
  spaces: TeamSpaceSummary[];
  orphans: ControlPlaneOperator[];
  selectedId: string;
  loaded: boolean;
  error: string;
  onSelect: (id: string) => void;
  onChanged: () => void;
}) {
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return spaces.filter((s) => !q || `${s.name} ${s.slug} ${s.owners.map((o) => o.name).join(" ")}`.toLowerCase().includes(q));
  }, [spaces, query]);

  return (
    <aside className="acc-list">
      <div className="acc-list-head">
        <span className="acc-list-count">{shown.length === spaces.length ? `共 ${spaces.length} 个` : `筛出 ${shown.length} / ${spaces.length}`}</span>
      </div>
      <div className="acc-list-tools">
        <label className="input">
          <IconSearch />
          <input aria-label="搜索团队空间" placeholder="搜索空间 / owner" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      </div>
      {error && <p className="err acc-list-err">{error}</p>}
      <div className="acc-list-body">
        <Orphans token={token} rows={orphans} onChanged={onChanged} />
        {shown.map((s) => (
          <div
            key={s.id}
            data-id={s.id}
            role="option"
            aria-selected={s.id === selectedId}
            className={`acc-row${s.id === selectedId ? " on" : ""}`}
            onClick={() => onSelect(s.id)}
          >
            <span className="ava">{s.name.slice(0, 1).toUpperCase()}</span>
            <div className="acc-row-main">
              <div className="acc-row-name"><b>{s.name}</b></div>
              <div className="acc-row-sub">
                {s.owners.length ? s.owners.map((o) => o.name).join("、") : "无 owner"}
                <span className="acc-sep">·</span>{s.member_count} 成员
                <span className="acc-sep">·</span>{s.employee_count} 员工
              </div>
              {hasRisk(s) && (
                <div className="acc-row-sub acc-risks">
                  {s.no_active_owner && <StatusDot tone="bad">没有可用的 owner</StatusDot>}
                  {s.stuck_employee_count > 0 && <StatusDot tone="warn">{s.stuck_employee_count} 个员工无人能唤醒</StatusDot>}
                </div>
              )}
            </div>
          </div>
        ))}
        {!shown.length && <EmptyState loading={!loaded}>{spaces.length ? "没有符合条件的团队空间。" : "暂无团队空间。"}</EmptyState>}
      </div>
    </aside>
  );
}
