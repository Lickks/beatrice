import { useEffect, useState, type ReactNode } from "react";
import { useEscape } from "./hooks";

export type Precheck = { text: string; tone: "ok" | "warn" | "bad" };
export type ImpactFailure = { name: string; reason: string };

const PRE_GLYPH = { ok: "✓", warn: "▲", bad: "■" } as const;

/**
 * 影响单：右侧滑出，四格头「动到谁 / 动到什么 / 能否撤回 / 现在」。
 * Esc 与点遮罩可关；busy 时不可关。confirmName 给出时需输入该名字才能点主按钮。
 */
export function ImpactSheet({
  open,
  title,
  onClose,
  busy = false,
  who,
  what,
  undo,
  now,
  children,
  precheck,
  confirmName,
  failures,
  error,
  primary,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  busy?: boolean;
  who: ReactNode;
  what: ReactNode;
  undo: ReactNode;
  now: ReactNode;
  /** 正文 */
  children?: ReactNode;
  precheck?: Precheck[];
  confirmName?: string;
  /** 批量部分失败：单内列出「失败 N 个：名字：原因」 */
  failures?: ImpactFailure[];
  error?: string | null;
  primary: { label: string; onClick: () => void; danger?: boolean; disabled?: boolean };
}) {
  const [typed, setTyped] = useState("");
  useEffect(() => {
    if (open) setTyped("");
  }, [open]);
  useEscape(open && !busy, onClose);
  if (!open) return null;

  const nameOk = !confirmName || typed === confirmName;
  return (
    <div
      className="sheet-layer"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <aside className="sheet" role="dialog" aria-modal="true" aria-label={title}>
        <header className="sheet-head">
          <h2>{title}</h2>
          <button type="button" className="btn-icon" aria-label="关闭" disabled={busy} onClick={onClose}>
            ✕
          </button>
        </header>
        <dl className="sheet-rows">
          <dt>动到谁</dt>
          <dd>{who}</dd>
          <dt>动到什么</dt>
          <dd>{what}</dd>
          <dt>能否撤回</dt>
          <dd>{undo}</dd>
          <dt>现在</dt>
          <dd>{now}</dd>
        </dl>
        <div className="sheet-body">
          {children}
          {precheck && precheck.length > 0 && (
            <ul className="precheck" aria-label="预检">
              {precheck.map((p, i) => (
                <li key={i} className={`tone-${p.tone}`}>
                  {PRE_GLYPH[p.tone]} {p.text}
                </li>
              ))}
            </ul>
          )}
          {failures && failures.length > 0 && (
            <div className="impact-failures">
              失败 {failures.length} 个：
              <ul>
                {failures.map((f, i) => (
                  <li key={i}>
                    {f.name}：{f.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {error && <p className="step-error">■ {error}</p>}
          {confirmName && (
            <label className="impact-typed">
              <span>输入「{confirmName}」以确认</span>
              <input className="input" value={typed} disabled={busy} onChange={(e) => setTyped(e.target.value)} />
            </label>
          )}
        </div>
        <footer className="sheet-foot">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className={primary.danger ? "btn btn-danger" : "btn btn-primary"}
            disabled={busy || primary.disabled || !nameOk}
            onClick={primary.onClick}
          >
            {busy ? "处理中…" : primary.label}
          </button>
        </footer>
      </aside>
    </div>
  );
}

/** 「动到谁」批量写法：「N 个账号」，可展开名单。 */
export function ImpactBatch({ noun, names }: { noun: string; names: string[] }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div>
      {names.length} 个{noun}{" "}
      <button type="button" className="link" aria-expanded={expanded} onClick={() => setExpanded((x) => !x)}>
        {expanded ? "收起名单" : "展开名单"}
      </button>
      {expanded && (
        <ul className="impact-names">
          {names.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
