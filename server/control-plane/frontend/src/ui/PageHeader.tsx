import { Fragment, type ReactNode } from "react";
import type { Tone } from "./controls";

/**
 * 页头两行：第一行标题 + 计数 + 右侧操作；第二行读数（通常是 ReadingLine）。
 * 没有读数时只有第一行。读数长了在第二行换行，不挤标题。
 */
export function PageHeader({
  title,
  count,
  readout,
  actions,
}: {
  title: string;
  count?: number | string;
  readout?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-head">
      <div className="page-head-row">
        <h1>{title}</h1>
        {count != null && <span className="page-count">{count}</span>}
        {actions && <div className="page-actions">{actions}</div>}
      </div>
      {readout && <div className="page-readout">{readout}</div>}
    </header>
  );
}

export type ReadingItem = {
  key: string;
  label: string;
  value: ReactNode;
  tone?: Tone;
  onClick?: () => void;
};

/** 一行可点的读数，项与项之间用「·」分隔。 */
export function ReadingLine({ items }: { items: ReadingItem[] }) {
  return (
    <div className="reading-line">
      {items.map((it, i) => {
        const inner = (
          <>
            <span className="reading-label">{it.label}</span>
            <span className={`reading-value ${it.tone ? `tone-${it.tone}` : ""}`}>{it.value}</span>
          </>
        );
        return (
          <Fragment key={it.key}>
            {i > 0 && <span className="reading-sep" aria-hidden>·</span>}
            {it.onClick ? (
              <button type="button" className="reading" onClick={it.onClick}>
                {inner}
              </button>
            ) : (
              <span className="reading">{inner}</span>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
