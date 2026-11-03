// 查询条（用量 / 合规 / 日志共用）：条件项未设时显示「+ 名称」，已设时「名称：值」可清除。
// 条件写进 URL，由各页面自己读写；这里只负责展示和弹出选择。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useEscape } from "../../ui";
import "./insights.css";

export type Opt = {
  value: string;
  label: string;
  /** 右侧补充说明 */
  sub?: string;
  /** 分组名，同名选项归在一起 */
  group?: string;
  /** 额外的搜索文本（搜索按 label 与它匹配） */
  search?: string;
};

const SEARCH_AT = 8;

export function OptionList({
  options,
  value,
  onPick,
}: {
  options: Opt[];
  value?: string;
  onPick: (v: string) => void;
}) {
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const shown = needle
    ? options.filter((o) => `${o.label} ${o.search ?? ""}`.toLowerCase().includes(needle))
    : options;
  const groups: [string | undefined, Opt[]][] = [];
  for (const o of shown) {
    let g = groups.find(([k]) => k === o.group);
    if (!g) {
      g = [o.group, []];
      groups.push(g);
    }
    g[1].push(o);
  }
  return (
    <div className="opt-list">
      {options.length >= SEARCH_AT && (
        <input
          className="input opt-search"
          placeholder="搜索"
          aria-label="搜索选项"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      )}
      {groups.map(([g, opts]) => (
        <div key={g ?? ""} className="opt-group">
          {g && <div className="opt-group-title">{g}</div>}
          {opts.map((o) => (
            <button
              type="button"
              key={o.value}
              className={`opt${o.value === value ? " is-on" : ""}`}
              aria-pressed={o.value === value}
              onClick={() => onPick(o.value)}
            >
              <span className="opt-mark">{o.value === value ? "✓" : ""}</span>
              <span className="opt-label">{o.label}</span>
              {o.sub && <span className="opt-sub">{o.sub}</span>}
            </button>
          ))}
        </div>
      ))}
      {shown.length === 0 && <div className="opt-empty">没有匹配的选项</div>}
    </div>
  );
}

export function QueryChip({
  label,
  valueLabel,
  options,
  value,
  onPick,
  onClear,
  footer,
}: {
  label: string;
  /** 已设时显示的值；undefined 表示未设 */
  valueLabel?: string;
  options: Opt[];
  value?: string;
  onPick: (v: string) => void;
  onClear?: () => void;
  /** 弹层底部的附加内容（如自定义日期），拿到 close 可收起弹层 */
  footer?: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  useEscape(open, () => setOpen(false));
  const set = valueLabel !== undefined;
  return (
    <div className="qchip-wrap" ref={wrap}>
      <div className={`qchip${set ? " is-set" : ""}`}>
        <button
          type="button"
          className="qchip-main"
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {set ? `${label}：${valueLabel}` : `+ ${label}`}
        </button>
        {set && onClear && (
          <button type="button" className="qchip-x" aria-label={`清除${label}`} onClick={onClear}>
            ×
          </button>
        )}
      </div>
      {open && (
        <div className="qpop" role="listbox" aria-label={label}>
          <OptionList
            options={options}
            value={value}
            onPick={(v) => {
              setOpen(false);
              onPick(v);
            }}
          />
          {footer && <div className="qpop-foot">{footer(() => setOpen(false))}</div>}
        </div>
      )}
    </div>
  );
}

/** 查询条外框；「清除条件」一次清空本页条件（时间范围另记，不在其中）。 */
export function QueryBar({
  children,
  canClear,
  onClear,
}: {
  children: ReactNode;
  canClear: boolean;
  onClear: () => void;
}) {
  return (
    <div className="qbar" role="toolbar" aria-label="查询条件">
      {children}
      {canClear && (
        <button type="button" className="link qbar-clear" onClick={onClear}>
          清除条件
        </button>
      )}
    </div>
  );
}
