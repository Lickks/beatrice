import { Fragment, useState, type KeyboardEvent, type ReactNode } from "react";
import { BlockState, EmptyState } from "./feedback";
import { useMediaQuery } from "./hooks";

export type Column<T> = {
  key: string;
  title: ReactNode;
  render: (row: T) => ReactNode;
  width?: number | string;
  align?: "left" | "right";
  /**
   * 窄屏（< 1000px）优先级：1、2 始终可见；3 及以上收进行内「展开」。
   * 桌面宽度下全部可见。
   */
  priority?: 1 | 2 | 3 | 4;
};

export type TableProps<T> = {
  columns: Column<T>[];
  rows: T[] | undefined;
  rowKey: (row: T) => string;
  /** 行点击（含回车）。传了就整行可点。 */
  onRowClick?: (row: T) => void;
  /** 当前选中行（高亮，左侧青条） */
  selectedKey?: string | null;
  /** 勾选：传了就出现勾选列 */
  selection?: { selected: Set<string>; onChange: (next: Set<string>) => void };
  loading?: boolean;
  /** 读取失败（真值即失败）；有旧数据时仍显示旧行 */
  error?: unknown;
  onRetry?: () => void;
  /** 块内空状态文案 */
  emptyText: string;
  /** 无障碍名称 */
  label: string;
};

/** 满宽表格：行 36px。空 / 加载 / 失败状态都在表格体里给一行。 */
export function Table<T>({
  columns,
  rows,
  rowKey,
  onRowClick,
  selectedKey,
  selection,
  loading = false,
  error,
  onRetry,
  emptyText,
  label,
}: TableProps<T>) {
  const narrow = useMediaQuery("(max-width: 999px)");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const visible = narrow ? columns.filter((c) => (c.priority ?? 1) <= 2) : columns;
  const overflow = narrow ? columns.filter((c) => (c.priority ?? 1) > 2) : [];
  const colCount = visible.length + (selection ? 1 : 0) + (overflow.length ? 1 : 0);
  const data = rows ?? [];
  const hasData = data.length > 0;

  const toggleAll = () => {
    if (!selection) return;
    const allOn = data.length > 0 && data.every((r) => selection.selected.has(rowKey(r)));
    selection.onChange(allOn ? new Set() : new Set(data.map(rowKey)));
  };
  const toggleOne = (key: string) => {
    if (!selection) return;
    const next = new Set(selection.selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    selection.onChange(next);
  };
  const toggleExpand = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div className="table-wrap">
      <table className="table" aria-label={label}>
        <thead>
          <tr>
            {selection && (
              <th className="col-check">
                <input
                  type="checkbox"
                  aria-label="全选"
                  checked={data.length > 0 && data.every((r) => selection.selected.has(rowKey(r)))}
                  onChange={toggleAll}
                />
              </th>
            )}
            {visible.map((c) => (
              <th key={c.key} style={{ width: c.width }} className={c.align === "right" ? "align-right" : undefined}>
                {c.title}
              </th>
            ))}
            {overflow.length > 0 && <th className="col-more" aria-label="展开" />}
          </tr>
        </thead>
        <tbody>
          {!hasData && (
            <tr className="table-state">
              <td colSpan={colCount}>
                <BlockState hasData={false} loading={loading} error={error} onRetry={onRetry}>
                  <EmptyState text={emptyText} />
                </BlockState>
              </td>
            </tr>
          )}
          {hasData && error ? (
            <tr className="table-state">
              <td colSpan={colCount}>
                <BlockState hasData error={error} onRetry={onRetry} />
              </td>
            </tr>
          ) : null}
          {data.map((row) => {
            const key = rowKey(row);
            const isSel = selectedKey === key || (selection?.selected.has(key) ?? false);
            const isOpen = expanded.has(key);
            const handleKey = (e: KeyboardEvent<HTMLTableRowElement>) => {
              if (onRowClick && e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                onRowClick(row);
              }
            };
            return (
              <Fragment key={key}>
                <tr
                  className={`${onRowClick ? "is-row" : ""}${isSel ? " is-selected" : ""}`}
                  tabIndex={onRowClick ? 0 : undefined}
                  onClick={onRowClick ? () => onRowClick(row) : undefined}
                  onKeyDown={onRowClick ? handleKey : undefined}
                >
                  {selection && (
                    <td className="col-check" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`选择 ${key}`}
                        checked={selection.selected.has(key)}
                        onChange={() => toggleOne(key)}
                      />
                    </td>
                  )}
                  {visible.map((c) => (
                    <td key={c.key} className={c.align === "right" ? "align-right" : undefined}>
                      {c.render(row)}
                    </td>
                  ))}
                  {overflow.length > 0 && (
                    <td className="col-more" onClick={(e) => e.stopPropagation()}>
                      <button type="button" className="link" aria-expanded={isOpen} onClick={() => toggleExpand(key)}>
                        {isOpen ? "收起" : "展开"}
                      </button>
                    </td>
                  )}
                </tr>
                {isOpen && overflow.length > 0 && (
                  <tr className="row-detail">
                    <td colSpan={colCount}>
                      {overflow.map((c) => (
                        <div key={c.key} className="row-detail-item">
                          <span className="muted">{c.title}</span>
                          <span>{c.render(row)}</span>
                        </div>
                      ))}
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
