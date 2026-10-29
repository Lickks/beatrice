// 团队空间列表页正文：关键数字带、搜索、满宽列表表格，表格下方是已删空间遗留的数字员工。
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ControlPlaneOperator, TeamSpaceSummary } from "../../api";
import { EmptyState, Section, Stat, Stats, StatusDot, Toolbar } from "../../components/ui";
import { IconSearch } from "../../icons";
import { fmt, fmtCost } from "../insights/format";
import Orphans from "./Orphans";
import { hasRisk, spacePath } from "./teamShared";

export default function SpaceList({
  token,
  spaces,
  orphans,
  loaded,
  onChanged,
}: {
  token: string;
  spaces: TeamSpaceSummary[];
  orphans: ControlPlaneOperator[];
  loaded: boolean;
  onChanged: () => void;
}) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return spaces.filter((s) => !q || `${s.name} ${s.slug} ${s.owners.map((o) => o.name).join(" ")}`.toLowerCase().includes(q));
  }, [spaces, query]);
  const totals = useMemo(
    () => ({
      employees: spaces.reduce((a, s) => a + s.employee_count, 0),
      runs: spaces.reduce((a, s) => a + s.runs_7d, 0),
      failed: spaces.reduce((a, s) => a + s.failed_runs_7d, 0),
      tokens: spaces.reduce((a, s) => a + s.tokens_7d, 0),
      cost: spaces.reduce((a, s) => a + s.cost_7d, 0),
      risky: spaces.filter(hasRisk).length,
    }),
    [spaces],
  );

  if (!loaded) return <EmptyState loading />;

  return (
    <>
      <Stats>
        <Stat label="团队空间" value={spaces.length} sub={totals.risky ? `${totals.risky} 个有风险` : "没有风险"} />
        <Stat label="数字员工" value={totals.employees} />
        <Stat label="近 7 天运行" value={totals.runs} sub={totals.failed ? `${totals.failed} 次失败` : undefined} />
        <Stat label="近 7 天 Token" value={fmt(totals.tokens)} />
        <Stat label="近 7 天费用（美元）" value={fmtCost(totals.cost)} />
        <Stat label="遗留员工" value={orphans.length} sub={orphans.length ? "在下方清理" : undefined} />
      </Stats>

      <Toolbar end={<span className="toolbar-count">{shown.length === spaces.length ? `共 ${spaces.length} 个` : `筛出 ${shown.length} / ${spaces.length}`}</span>}>
        <label className="input">
          <IconSearch />
          <input aria-label="搜索团队空间" placeholder="搜索空间 / owner" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      </Toolbar>

      {shown.length ? (
        <div className="ltable">
          <table>
            <thead>
              <tr>
                <th>空间</th>
                <th className="r">成员</th>
                <th className="r">数字员工</th>
                <th className="r">近 7 天运行</th>
                <th className="r">近 7 天 Token</th>
                <th className="r">近 7 天费用（美元）</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((s) => (
                <tr key={s.id} data-id={s.id} className="clickable" onClick={() => navigate(spacePath(s.id))}>
                  <td>
                    <div className="cell-main">
                      <span className="ava">{s.name.slice(0, 1).toUpperCase()}</span>
                      <div>
                        <b>{s.name}</b>
                        <div className="cell-sub">{s.owners.length ? s.owners.map((o) => o.name).join("、") : "无 owner"}</div>
                      </div>
                    </div>
                  </td>
                  <td className="r">{s.member_count}</td>
                  <td className="r">{s.employee_count}</td>
                  <td className="r">
                    {s.runs_7d}
                    {s.failed_runs_7d > 0 && <span className="team-failed"> （{s.failed_runs_7d} 失败）</span>}
                  </td>
                  <td className="r">{fmt(s.tokens_7d)}</td>
                  <td className="r">{fmtCost(s.cost_7d)}</td>
                  <td>
                    {hasRisk(s) ? (
                      <div className="team-risks">
                        {s.no_active_owner && <StatusDot tone="bad">没有可用的 owner</StatusDot>}
                        {s.stuck_employee_count > 0 && <StatusDot tone="warn">{s.stuck_employee_count} 个员工无人能唤醒</StatusDot>}
                      </div>
                    ) : (
                      <StatusDot tone="ok">正常</StatusDot>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState>{spaces.length ? "没有符合条件的团队空间。" : "暂无团队空间。"}</EmptyState>
      )}

      <Orphans token={token} rows={orphans} onChanged={onChanged} />
    </>
  );
}
