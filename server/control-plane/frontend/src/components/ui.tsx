// 管理端公用小组件：页面骨架、卡片、状态点、仪表条、分段控件、开关、设置行、右侧属性栏、toast、
// 就地编辑、复制、相对时间、记住筛选；列表页工具栏、详情页返回链接与容器。
import { ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { IconBack, IconClose } from "../icons";
import { copyText } from "../copyText";

export function PageHeader({
  title,
  count,
  desc,
  crumb,
  actions,
  busy,
}: {
  title: ReactNode;
  count?: ReactNode;
  desc?: ReactNode;
  crumb?: ReactNode;
  /** 右侧操作区：次要操作 → 刷新 → 主操作（反相按钮放最右）。 */
  actions?: ReactNode;
  /** 刷新中：保留旧数据，只在页头右侧显示灰字「刷新中…」。 */
  busy?: boolean;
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
      {(actions || busy) && (
        <div className="page-actions">
          {busy && <span className="page-busy">刷新中…</span>}
          {actions}
        </div>
      )}
    </header>
  );
}

export function PageBody({ children }: { children: ReactNode }) {
  return <div className="page-body">{children}</div>;
}

export function Card({ children, pad = true, className = "" }: { children: ReactNode; pad?: boolean; className?: string }) {
  return <div className={`card${pad ? " pad" : ""}${className ? " " + className : ""}`}>{children}</div>;
}

/** 加载中 / 空：卡片内居中灰字。loading 为真时固定显示「加载中…」，否则显示 children。 */
export function EmptyState({ children, loading }: { children?: ReactNode; loading?: boolean }) {
  return <div className="empty-state">{loading ? "加载中…" : children}</div>;
}

/** 出错：页头下方一条浅底细边的错误条，危险色文字，可带「重试」。 */
export function ErrorBar({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return (
    <div className="error-bar" role="alert">
      <span>{children}</span>
      {onRetry && (
        <button type="button" className="secondary sm" onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  );
}

/** 柱状图 x 轴标签的间隔：最多显示约 10 个，保证不重叠。 */
export function barLabelStep(count: number) {
  return Math.max(1, Math.ceil(count / 10));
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
  fill,
}: {
  value: number;
  label?: ReactNode;
  warnAt?: number;
  badAt?: number;
  /** 表格里用：格内填充条，数字压在条上 */
  fill?: boolean;
}) {
  const v = Math.max(0, Math.min(100, value));
  const tone = v > badAt ? "bad" : v > warnAt ? "warn" : "";
  return (
    <span className={`meter${fill ? " fill" : ""}`}>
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
    <>
      <div className="side-panel-mask" onClick={onClose} />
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
    </>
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

// ── 就地编辑：点值弹出选项，选中即调用 onChange；失败时 toast 报错并保持原值
export type InlineOption = { value: string; label: ReactNode; hint?: ReactNode; disabled?: boolean };
export function InlineSelect({
  value,
  options,
  onChange,
  display,
  footer,
  disabled,
}: {
  value: string;
  options: InlineOption[];
  onChange: (value: string) => void | Promise<unknown>;
  display?: ReactNode;
  footer?: ReactNode;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  const current = options.find((o) => o.value === value);
  const pick = async (v: string) => {
    setOpen(false);
    if (v === value) return;
    setBusy(true);
    try {
      await onChange(v);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), { ms: 8000 });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="inline-select" ref={ref}>
      <button type="button" className="inline-select-value" disabled={disabled || busy} onClick={() => setOpen((o) => !o)}>
        <span>{busy ? "保存中…" : display ?? current?.label ?? value}</span>
        {!disabled && <span className="inline-select-chev" aria-hidden>▾</span>}
      </button>
      {open && (
        <div className="inline-select-menu" role="listbox">
          {options.map((o) => (
            <button
              type="button"
              key={o.value}
              role="option"
              aria-selected={o.value === value}
              className={o.value === value ? "on" : ""}
              disabled={o.disabled}
              onClick={() => void pick(o.value)}
            >
              <span>{o.label}</span>
              {o.hint && <small>{o.hint}</small>}
            </button>
          ))}
          {footer && <div className="inline-select-foot">{footer}</div>}
        </div>
      )}
    </div>
  );
}

/** 点一下复制，悬停显示「点击复制」。用于 ID、地址、会话号。 */
export function Copyable({ text, children, mono = true }: { text: string; children?: ReactNode; mono?: boolean }) {
  return (
    <button
      type="button"
      className={`copyable${mono ? " mono" : ""}`}
      title="点击复制"
      onClick={async (e) => {
        e.stopPropagation();
        toast((await copyText(text)) ? "已复制" : "复制失败，请手动选中复制");
      }}
    >
      {children ?? text}
    </button>
  );
}

/** 相对时间（刚刚 / 5 分钟前 / 昨天 14:02 / 10-12），悬停看完整时间。 */
export function RelTime({ value, empty = "—" }: { value?: string | number | null; empty?: string }) {
  if (value === null || value === undefined || value === "") return <span className="faint">{empty}</span>;
  const d = new Date(typeof value === "number" && value < 1e12 ? value * 1000 : value);
  if (Number.isNaN(d.getTime())) return <span>{String(value)}</span>;
  return <span title={d.toLocaleString("zh-CN", { hour12: false })}>{relTime(d)}</span>;
}

export function relTime(d: Date, now = new Date()): string {
  const s = Math.round((now.getTime() - d.getTime()) / 1000);
  const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (s < 0) return d.toLocaleString("zh-CN", { hour12: false });
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86400000);
  if (days === 0) return `今天 ${hm}`;
  if (days === 1) return `昨天 ${hm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, "0")} ${hm}`;
  return d.toLocaleDateString("zh-CN");
}

/** 记住页面上的筛选、视图选择（localStorage，按 key 区分）。 */
export function usePersistedState<T>(key: string, initial: T): [T, (v: T) => void] {
  const full = `awb-admin:${key}`;
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(full);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const set = (next: T) => {
    setV(next);
    try {
      localStorage.setItem(full, JSON.stringify(next));
    } catch {
      /* 隐私模式写不进就只在内存里 */
    }
  };
  return [v, set];
}

// ── 信息层次：区块（标题在卡片外）、字段网格（标签在上值在下）、关键数字
/** 页面里的一块：L2 标题在卡片外，卡片内没有标题栏。plain=true 时不包卡片（内容自己是表格卡片或网格）。 */
export function Section({
  title,
  desc,
  actions,
  children,
  plain,
  flush,
  className = "",
}: {
  title?: ReactNode;
  desc?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  plain?: boolean;
  /** 卡片无内边距（里面直接放表格 / 列表） */
  flush?: boolean;
  className?: string;
}) {
  return (
    <section className={`section ${className}`}>
      {(title || actions) && (
        <header className="section-head">
          <div className="section-title">
            {title && <h2>{title}</h2>}
            {desc && <p>{desc}</p>}
          </div>
          {actions && <div className="section-actions">{actions}</div>}
        </header>
      )}
      {plain ? children : <div className={`card section-card${flush ? " flush" : ""}`}>{children}</div>}
    </section>
  );
}

/** 字段网格：每个 Field 标签在上、值在下，自动排列，不画线。 */
export function Fields({ children, min = 160 }: { children: ReactNode; min?: number }) {
  return (
    <dl className="fields" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${min}px, 1fr))` }}>
      {children}
    </dl>
  );
}

export function Field({ label, children, hint, strong, wide }: { label: ReactNode; children: ReactNode; hint?: ReactNode; strong?: boolean; wide?: boolean }) {
  return (
    <div className={`field${wide ? " wide" : ""}`}>
      <dt>{label}</dt>
      <dd className={strong ? "strong" : undefined}>{children}</dd>
      {hint && <dd className="field-hint">{hint}</dd>}
    </div>
  );
}

/** 关键数字组：一页一组，放最上面。 */
export function Stats({ children }: { children: ReactNode }) {
  return <div className="stats">{children}</div>;
}

export function Stat({ label, value, unit, sub, onClick }: { label: ReactNode; value: ReactNode; unit?: ReactNode; sub?: ReactNode; onClick?: () => void }) {
  const body = (
    <>
      <div className="stat-l">{label}</div>
      <div className="stat-v">
        {value}
        {unit && <small>{unit}</small>}
      </div>
      {sub && <div className="stat-s">{sub}</div>}
    </>
  );
  return onClick ? (
    <button type="button" className="stat stat-btn" onClick={onClick}>
      {body}
    </button>
  ) : (
    <div className="stat">{body}</div>
  );
}

/** 列表页的工具栏：左边搜索和筛选，右边计数或批量入口。 */
export function Toolbar({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return (
    <div className="toolbar">
      {children}
      <span className="toolbar-sp" />
      {end}
    </div>
  );
}

/** 详情页顶部的返回链接，指回所属列表页。 */
export function BackLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link className="back-link" to={to}>
      <IconBack />
      <span>{children}</span>
    </Link>
  );
}

/** 详情页的内容容器：单列、限宽，区块之间统一间距。 */
export function DetailPage({ children }: { children: ReactNode }) {
  return <div className="detail-page">{children}</div>;
}
