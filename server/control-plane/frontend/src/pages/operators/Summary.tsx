// 没选中账号时右侧的总览：关键数字 + 需要关注的账号。
import { AccountLabel } from "../../components/AccountLabel";
import { Section, Stat, Stats } from "../../components/ui";
import { isAi, lifecycleOf, QUOTA_TIGHT_PERCENT, sessionCountTotal, workspaceCount, type OperatorRow } from "../operatorShared";

export default function Summary({
  rows,
  quotaPct,
  onSelect,
}: {
  rows: OperatorRow[];
  quotaPct: Record<string, number>;
  onSelect: (id: string) => void;
}) {
  const ai = rows.filter(isAi).length;
  const unassigned = rows.filter((row) => !row.home_node_id);
  const tight = rows.filter((row) => (quotaPct[row.id] ?? 0) >= QUOTA_TIGHT_PERCENT);
  const todo = [
    { title: "未分配节点", rows: unassigned, note: () => "" },
    { title: "5 小时额度紧张", rows: tight, note: (row: OperatorRow) => `${quotaPct[row.id]}%` },
  ].filter((group) => group.rows.length);

  return (
    <div className="acc-summary">
      <Section>
        <Stats>
          <Stat label="账号" value={rows.length} />
          <Stat label="真人 / 数字员工" value={`${rows.length - ai} / ${ai}`} />
          <Stat label="启用" value={rows.filter((row) => lifecycleOf(row) === "active").length} />
          <Stat label="未分配节点" value={unassigned.length} />
          <Stat label="工作区" value={rows.reduce((sum, row) => sum + workspaceCount(row), 0)} />
          <Stat label="运行中会话" value={sessionCountTotal(rows)} />
        </Stats>
      </Section>
      {todo.length > 0 && (
        <Section title="需要关注" desc="点一个账号直接进入详情">
          {todo.map((group) => (
            <div className="acc-todo-group" key={group.title}>
              <h3 className="sub-title">{group.title} · {group.rows.length}</h3>
              <div className="acc-todo">
                {group.rows.slice(0, 8).map((row) => (
                  <button key={row.id} type="button" className="secondary sm" onClick={() => onSelect(row.id)}>
                    <AccountLabel op={row} />{group.note(row) && <span className="muted"> {group.note(row)}</span>}
                  </button>
                ))}
                {group.rows.length > 8 && <span className="muted">还有 {group.rows.length - 8} 个</span>}
              </div>
            </div>
          ))}
        </Section>
      )}
      <p className="acc-pick-hint">← 从左侧选一个账号</p>
    </div>
  );
}
