// 明细清单（用量 / 合规 / 日志共用）：点字段名排序（再点反向），默认每页 100 行，可一次显示全部。
import { useState, type ReactNode } from "react";
import { EmptyState } from "../../ui";
import "./insights.css";

export type GridCol<T> = {
  key: string;
  title: ReactNode;
  render: (row: T) => ReactNode;
  /** 排序值；不给则该列不可排序 */
  sort?: (row: T) => number | string;
  /** 数字列：第一次点击降序；文本列第一次点击升序 */
  numeric?: boolean;
  align?: "left" | "right";
};

export type GridSort = { key: string; dir: "asc" | "desc" };

const LIMIT = 100;

export function DataGrid<T>({
  label,
  columns,
  rows,
  rowKey,
  defaultSort,
  emptyText,
  loading = false,
  spanText,
}: {
  label: string;
  columns: GridCol<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  defaultSort: GridSort;
  emptyText: string;
  loading?: boolean;
  /** 返回文字时，该行除首列外合并为一个单元格显示这段文字（失败的节点用） */
  spanText?: (row: T) => string | null;
}) {
  const [sort, setSort] = useState<GridSort>(defaultSort);
  const [all, setAll] = useState(false);
  const col = columns.find((c) => c.key === sort.key);
  let sorted = rows;
  if (col?.sort) {
    const s = col.sort;
    sorted = [...rows].sort((a, b) => {
      const x = s(a);
      const y = s(b);
      const r =
        typeof x === "string" && typeof y === "string"
          ? x.localeCompare(y, "zh-CN")
          : x < y
            ? -1
            : x > y
              ? 1
              : 0;
      return sort.dir === "asc" ? r : -r;
    });
  }
  const shown = all ? sorted : sorted.slice(0, LIMIT);

  const pick = (c: GridCol<T>) => {
    if (!c.sort) return;
    setSort((prev) =>
      prev.key === c.key
        ? { key: c.key, dir: prev.dir === "asc" ? "desc" : "asc" }
        : { key: c.key, dir: c.numeric ? "desc" : "asc" }
    );
  };

  return (
    <div className="dgrid-wrap">
      <table className="dgrid" aria-label={label}>
        <thead>
          <tr>
            {columns.map((c) => (
              <th
                key={c.key}
                className={c.align === "right" || c.numeric ? "r" : undefined}
                aria-sort={
                  c.sort && sort.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : undefined
                }
              >
                {c.sort ? (
                  <button type="button" className="dgrid-sort" onClick={() => pick(c)}>
                    {c.title}
                    {sort.key === c.key && <span>{sort.dir === "asc" ? " ↑" : " ↓"}</span>}
                  </button>
                ) : (
                  c.title
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr>
              <td colSpan={columns.length}>
                <EmptyState loading text="" />
              </td>
            </tr>
          ) : rows.length === 0 ? (
            <tr>
              <td colSpan={columns.length}>
                <EmptyState text={emptyText} />
              </td>
            </tr>
          ) : (
            shown.map((row) => {
              const span = spanText?.(row) ?? null;
              return (
                <tr key={rowKey(row)}>
                  {span === null ? (
                    columns.map((c) => (
                      <td key={c.key} className={c.align === "right" || c.numeric ? "r" : undefined}>
                        {c.render(row)}
                      </td>
                    ))
                  ) : (
                    <>
                      <td>{columns[0].render(row)}</td>
                      <td colSpan={columns.length - 1} className="dgrid-span">
                        {span}
                      </td>
                    </>
                  )}
                </tr>
              );
            })
          )}
        </tbody>
      </table>
      {!all && sorted.length > LIMIT && (
        <div className="dgrid-more">
          已显示 {LIMIT} / {sorted.length} 行，
          <button type="button" className="link" onClick={() => setAll(true)}>
            显示全部
          </button>
        </div>
      )}
    </div>
  );
}
