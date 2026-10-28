import { KeyboardEvent, ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "../../components/ui";
import { message } from "./shared";

/**
 * 就地改文字：点值变输入框，回车 / 点「保存」提交，Esc 取消。
 * onSave 抛错时在输入框下方报错并保持编辑态；成功后 toast 并回到只读。
 */
export function InlineText({
  value, onSave, placeholder, hint, mono = false, display, label, required = true,
}: {
  value: string;
  onSave: (next: string) => Promise<unknown>;
  placeholder?: string;
  /** 编辑时显示在输入框下方的说明 */
  hint?: ReactNode;
  mono?: boolean;
  /** 只读态的显示内容，缺省显示 value */
  display?: ReactNode;
  label: string;
  required?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);
  useEffect(() => { if (editing) input.current?.select(); }, [editing]);
  const cancel = () => { setEditing(false); setError(""); setDraft(value); };
  const save = async () => {
    const next = draft.trim();
    if (required && !next) { setError("不能为空"); return; }
    if (next === value) { cancel(); return; }
    setBusy(true); setError("");
    try { await onSave(next); toast(`${label}已保存`); setEditing(false); } catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Enter") { event.preventDefault(); void save(); }
    if (event.key === "Escape") { event.stopPropagation(); cancel(); }
  };
  if (!editing) {
    return <span className="nw-inline">
      {display ?? (value || <span className="faint">{placeholder}</span>)}
      <button type="button" className="nw-pen quiet" title={`修改${label}`} aria-label={`修改${label}`} onClick={() => setEditing(true)}>
        <svg className="ic" viewBox="0 0 24 24"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
      </button>
    </span>;
  }
  return <span className="nw-inline-edit">
    <span className="nw-inline-row">
      <input ref={input} autoFocus value={draft} aria-label={label} className={mono ? "mono" : undefined} placeholder={placeholder} disabled={busy} onChange={(event) => setDraft(event.target.value)} onKeyDown={onKey} />
      <button type="button" className="sm" disabled={busy} onClick={() => void save()}>{busy ? "保存中…" : "保存"}</button>
      <button type="button" className="secondary sm" disabled={busy} onClick={cancel}>取消</button>
    </span>
    {error ? <span className="err nw-inline-note">{error}</span> : hint ? <span className="nw-inline-note">{hint}</span> : null}
  </span>;
}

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

export function Note({ value, tone = "warn" }: { value: ReactNode; tone?: "warn" | "bad" | "bare" }) {
  return value ? <div className={`nd-note ${tone}`}>{value}</div> : null;
}
export function Val({ children }: { children: ReactNode }) { return <span className="nd-val">{children}</span>; }
