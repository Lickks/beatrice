import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { fmtDateTime, fmtPercent, fmtTime, parseTime } from "../format";
import { friendlyError } from "../errors";
import { useToast } from "./toast";
import { useEscape } from "./hooks";

// ---------- 状态形状 ----------
export type Tone = "ok" | "warn" | "bad" | "off" | "busy";
const GLYPH: Record<Tone, string> = { ok: "●", warn: "▲", bad: "■", off: "○", busy: "◐" };

/** 状态：形状 + 文字。进行中只用青，正常只用绿。 */
export function StatusMark({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`mark tone-${tone}`}>
      <span className="mark-glyph" aria-hidden>{GLYPH[tone]}</span>
      <span>{children}</span>
    </span>
  );
}

// ---------- 占用条 ----------
/**
 * 占用条，数字在条上。value 为 0–100，null 显示「—」。
 * 超过 warnAt 琥珀、超过 badAt 砖红（严格大于）。
 */
export function Meter({
  value,
  label,
  warnAt = 75,
  badAt = 90,
}: {
  value: number | null;
  label?: ReactNode;
  warnAt?: number;
  badAt?: number;
}) {
  const v = value == null ? null : Math.max(0, Math.min(100, value));
  const level = v == null ? "" : v > badAt ? " meter-bad" : v > warnAt ? " meter-warn" : "";
  return (
    <div className={`meter${level}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={v ?? undefined}>
      <div className="meter-fill" style={{ width: `${v ?? 0}%` }} />
      <span className="meter-text">{label ?? (v == null ? "—" : fmtPercent(v))}</span>
    </div>
  );
}

// ---------- 分段 / 开关 ----------
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string; disabled?: boolean }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={o.value === value ? "is-on" : ""}
          aria-pressed={o.value === value}
          disabled={o.disabled}
          onClick={() => {
            if (o.value !== value) onChange(o.value);
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** 两态开关，只改草稿，保存后才生效（由调用方负责）。 */
export function Switch({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`switch${checked ? " is-on" : ""}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-knob" />
    </button>
  );
}

// ---------- 就地改 ----------
/**
 * 就地改文字或数字：点值进入编辑，回车或失焦保存，Esc 放弃。
 * 去首尾空白后与原值相同则不发请求。保存失败弹 8 秒提示，值回到原值。
 */
export function InlineText({
  value,
  onSave,
  kind = "text",
  placeholder = "未设置",
  label,
}: {
  value: string;
  onSave: (next: string) => Promise<void>;
  kind?: "text" | "number";
  placeholder?: string;
  label: string;
}) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState(value);
  const skipRef = useRef(false);
  const busyRef = useRef(false);
  const toast = useToast();

  const start = () => {
    setDraft(value);
    skipRef.current = false;
    setEditing(true);
  };

  const commit = async () => {
    if (busyRef.current || skipRef.current) return;
    const next = draft.trim();
    if (next === value.trim()) {
      setEditing(false);
      return;
    }
    busyRef.current = true;
    setSaving(true);
    try {
      await onSave(next);
    } catch (e) {
      toast({ tone: "error", text: friendlyError(e) });
    } finally {
      busyRef.current = false;
      setSaving(false);
      setEditing(false);
    }
  };

  if (saving) return <span className="muted">保存中…</span>;
  if (!editing) {
    return (
      <button type="button" className="inline-value" onClick={start} title="点击修改" aria-label={label}>
        {value || placeholder}
      </button>
    );
  }
  return (
    <input
      autoFocus
      className="input inline-input"
      aria-label={label}
      type={kind === "number" ? "number" : "text"}
      inputMode={kind === "number" ? "numeric" : undefined}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void commit();
        } else if (e.key === "Escape") {
          skipRef.current = true;
          setEditing(false);
        }
      }}
    />
  );
}

/** 就地选一项：点当前值展开，选中即保存；失败弹提示并保持原值；点外部或 Esc 收起。 */
export function InlineSelect({
  value,
  options,
  onSave,
  label,
}: {
  value: string;
  options: { value: string; label: string }[];
  onSave: (next: string) => Promise<void>;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const toast = useToast();
  const current = options.find((o) => o.value === value)?.label ?? value;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: globalThis.MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);
  useEscape(open, () => setOpen(false));

  const pick = async (next: string) => {
    if (next === value) {
      setOpen(false);
      return;
    }
    setSaving(true);
    try {
      await onSave(next);
    } catch (e) {
      toast({ tone: "error", text: friendlyError(e) });
    } finally {
      setSaving(false);
      setOpen(false);
    }
  };

  if (saving) return <span className="muted">保存中…</span>;
  return (
    <span className="inline-wrap" ref={wrapRef}>
      <button type="button" className="inline-value" aria-label={label} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {current}
      </button>
      {open && (
        <ul className="inline-list" role="listbox" aria-label={label}>
          {options.map((o) => (
            <li key={o.value}>
              <button type="button" role="option" aria-selected={o.value === value} onClick={() => void pick(o.value)}>
                {o.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </span>
  );
}

// ---------- 复制 / 时间 ----------
/** 点击复制（ID、哈希、会话号等）。不冒泡。 */
export function Copyable({ value, children, mono }: { value: string; children?: ReactNode; mono?: boolean }) {
  const toast = useToast();
  const copy = async (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    e.preventDefault();
    try {
      await navigator.clipboard.writeText(value);
      toast({ tone: "ok", text: "已复制" });
    } catch {
      toast({ tone: "error", text: "复制失败，请手动选中复制" });
    }
  };
  return (
    <button type="button" className={`copyable${mono ? " mono" : ""}`} title="点击复制" onClick={copy}>
      {children ?? value}
    </button>
  );
}

/** 时间：显示 fmtTime 口径，悬停显示 fmtDateTime 精确时间。 */
export function RelTime({ value }: { value: string | number | Date | null | undefined }) {
  const d = parseTime(value);
  return (
    <time dateTime={d ? d.toISOString() : undefined} title={d ? fmtDateTime(d) : undefined}>
      {fmtTime(value)}
    </time>
  );
}

// ---------- 更多操作 ----------
export type MenuItem = {
  key: string;
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** 禁用时写明原因 */
  disabledReason?: string;
};

/** 「⋯」菜单。点项先收起再执行；Esc、点外部、滚动、窗口尺寸变化都会收起。 */
export function MoreMenu({ items, label = "更多操作" }: { items: MenuItem[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onDown = (e: globalThis.MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <div className="more" ref={wrapRef}>
      <button type="button" className="btn more-trigger" aria-label={label} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        ⋯
      </button>
      {open && (
        <div className="menu" role="menu">
          {items.map((it) => (
            <button
              key={it.key}
              type="button"
              role="menuitem"
              className={`menu-item${it.danger ? " is-danger" : ""}`}
              disabled={it.disabled}
              onClick={() => {
                setOpen(false);
                it.onSelect();
              }}
            >
              <span>{it.label}</span>
              {it.disabled && it.disabledReason && <span className="menu-reason">{it.disabledReason}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
