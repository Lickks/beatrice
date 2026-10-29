import { ReactNode, useEffect, useRef, useState } from "react";

export type MenuItem = { key: string; label: ReactNode; onClick: () => void; disabled?: boolean; reason?: ReactNode; danger?: boolean };

/** ⋯ 更多菜单：点外面 / Esc 关闭；禁用项把原因直接写在菜单里，不靠悬停提示。 */
export function MoreMenu({ items, label = "更多操作" }: { items: MenuItem[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | globalThis.KeyboardEvent) => {
      if (event instanceof globalThis.KeyboardEvent ? event.key === "Escape" : !ref.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", close); };
  }, [open]);
  return <div className="nw-more" ref={ref}>
    <button type="button" className="secondary icon-only" aria-label={label} aria-expanded={open} title={label} onClick={() => setOpen((value) => !value)}>
      <svg className="ic" viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="19" cy="12" r="1.2" /></svg>
    </button>
    {open && <div className="nw-menu" role="menu">
      {items.map((item) => <button key={item.key} type="button" role="menuitem" className={`nw-menu-item${item.danger ? " red" : ""}`} disabled={item.disabled} onClick={() => { setOpen(false); item.onClick(); }}>
        <span>{item.label}</span>
        {item.disabled && item.reason && <small>{item.reason}</small>}
      </button>)}
    </div>}
  </div>;
}

/** 一行提示：12 / t3，没有色块和分隔线；warn 稍深，bad 用危险色。 */
export function Note({ value, tone = "warn", pad }: { value: ReactNode; tone?: "warn" | "bad" | "bare"; pad?: boolean }) {
  return value ? <p className={`nw-note ${tone}${pad ? " pad" : ""}`}>{value}</p> : null;
}
