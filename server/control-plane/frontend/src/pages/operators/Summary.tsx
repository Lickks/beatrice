// 没选中账号时右侧的总览：几个计数 + 需要处理的账号。
import { Card } from "../../components/ui";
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
  const cells: Array<[string, string | number, string?]> = [
    ["账号", rows.length],
    ["真人 / 数字员工", `${rows.length - ai} / ${ai}`],
    ["启用", rows.filter((row) => lifecycleOf(row) === "active").length],
    ["未分配节点", unassigned.length],
    ["工作区", rows.reduce((sum, row) => sum + workspaceCount(row), 0)],
    ["运行中会话", sessionCountTotal(rows)],
  ];
  const todo = [
    { title: "未分配节点", rows: unassigned, note: () => "" },
    { title: "5 小时额度紧张", rows: tight, note: (row: OperatorRow) => `${quotaPct[row.id]}%` },
  ].filter((group) => group.rows.length);

  return (
    <div className="acc-summary">
      <Card pad={false}>
        <div className="acc-summary-grid">
          {cells.map(([label, value]) => (
            <div className="stat-cell" key={label}>
              <div className="l">{label}</div>
              <div className="v">{value}</div>
            </div>
          ))}
        </div>
      </Card>
      {todo.map((group) => (
        <Card key={group.title}>
          <div className="acc-todo-title">{group.title} <span className="muted">{group.rows.length}</span></div>
          <div className="acc-todo">
            {group.rows.slice(0, 8).map((row) => (
              <button key={row.id} type="button" className="secondary sm" onClick={() => onSelect(row.id)}>
                {row.username}{group.note(row) && <span className="muted"> {group.note(row)}</span>}
              </button>
            ))}
            {group.rows.length > 8 && <span className="muted">还有 {group.rows.length - 8} 个</span>}
          </div>
        </Card>
      ))}
      <p className="acc-pick-hint">← 从左侧选一个账号</p>
    </div>
  );
}
