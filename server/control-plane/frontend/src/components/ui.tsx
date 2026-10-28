// 管理端公用小组件：页面骨架、卡片、状态点、仪表条、分段控件、开关、设置行、右侧属性栏、toast。
import { ReactNode, useEffect, useState } from "react";
import { IconClose } from "../icons";

export function PageHeader({
  title,
  count,
  desc,
  crumb,
  actions,
}: {
  title: ReactNode;
  count?: ReactNode;
  desc?: ReactNode;
  crumb?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-head">
      <div className="page-head-main">
        <div>
          {crumb && <p className="page-crumb">{crumb}</p>}
          <h1 className="page-title">
            {title}
            {count != null && <span className="page-count"> {count}</span>}
          </h1>
          {desc && <p className="page-desc">{desc}</p>}
        </div>
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

export function PageBody({ children }: { children: ReactNode }) {
  return <div className="page-body">{children}</div>;
}

export function Card({ children, pad = true, className = "" }: { children: ReactNode; pad?: boolean; className?: string }) {
  return <div className={`card${pad ? " pad" : ""}${className ? " " + className : ""}`}>{children}</div>;
}

export type Tone = "ok" | "warn" | "bad" | "off";

export function StatusDot({ tone, children }: { tone: Tone; children?: ReactNode }) {
  return (
    <span className="st">
      <i className={`dot ${tone}`} />
      {children}
    </span>
  );
}

/** value 为 0–100 的百分数；超过 warnAt 变琥珀、超过 badAt 变红。 */
export function Meter({
  value,
  label,
  warnAt = 75,
  badAt = 90,
}: {
  value: number;
  label?: ReactNode;
  warnAt?: number;
  badAt?: number;
}) {
  const v = Math.max(0, Math.min(100, value));
  const tone = v > badAt ? "bad" : v > warnAt ? "warn" : "";
  return (
    <span className="meter">
      <span className="bar">
        <i className={tone} style={{ width: `${v}%` }} />
      </span>
      <span className="v">{label ?? `${Math.round(v)}%`}</span>
    </span>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: ReactNode }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="seg" role="group">
      {options.map((o) => (
        <button key={o.value} type="button" className={o.value === value ? "on" : ""} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`sw${checked ? " on" : ""}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

export function SettingsSection({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="sec">
      <h2>{title}</h2>
      <div className="card">{children}</div>
    </section>
  );
}

export function SettingsRow({ label, desc, children }: { label: ReactNode; desc?: ReactNode; children?: ReactNode }) {
  return (
    <div className="srow">
      <div>
        <div className="srow-lbl">{label}</div>
        {desc && <div className="srow-dsc">{desc}</div>}
      </div>
      {children && <div className="srow-ctl">{children}</div>}
    </div>
  );
}

/** 340px 右侧属性栏。放在 `.split` 里与 `.split-main` 并排；Esc 关闭。 */
export function SidePanel({
  title,
  sub,
  onClose,
  children,
}: {
  title: ReactNode;
  sub?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <aside className="side-panel">
      <div className="side-panel-head">
        <div>
          <h2>{title}</h2>
          {sub && <p>{sub}</p>}
        </div>
        <button type="button" className="iconb" onClick={onClose} aria-label="关闭">
          <IconClose />
        </button>
      </div>
      {children}
    </aside>
  );
}

// ── Toast：任何地方 toast("已删除", { undo }) ；App 根部挂一个 <Toast />
type ToastItem = { id: number; text: string; undo?: () => void };
let current: ToastItem | null = null;
let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<(t: ToastItem | null) => void>();
const emit = () => listeners.forEach((l) => l(current));

export function toast(text: string, opts: { undo?: () => void; ms?: number } = {}) {
  current = { id: ++seq, text, undo: opts.undo };
  emit();
  clearTimeout(timer);
  timer = setTimeout(() => {
    current = null;
    emit();
  }, opts.ms ?? 4000);
}

export function Toast() {
  const [item, setItem] = useState<ToastItem | null>(current);
  useEffect(() => {
    listeners.add(setItem);
    return () => void listeners.delete(setItem);
  }, []);
  if (!item) return null;
  return (
    <div className="toast" role="status" key={item.id}>
      <span>{item.text}</span>
      {item.undo && (
        <button
          type="button"
          onClick={() => {
            item.undo?.();
            current = null;
            emit();
          }}
        >
          撤销
        </button>
      )}
    </div>
  );
}
