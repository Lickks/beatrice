import type { ReactNode } from "react";

/** 详情页里的一块：小标题 + 右侧动作 + 内容。 */
export default function Block({ title, action, children, className = "" }: { title: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`acc-block ${className}`}>
      <header className="acc-block-head">
        <h3>{title}</h3>
        {action && <div className="acc-block-act">{action}</div>}
      </header>
      <div className="acc-block-body">{children}</div>
    </section>
  );
}

/** 一行「名称 — 值」。 */
export function KV({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="acc-kv">
      <span className="acc-kv-l">{label}</span>
      <span className="acc-kv-v">{children}</span>
    </div>
  );
}
