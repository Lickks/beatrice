// 小操作菜单：点按钮弹出一列操作。菜单用 fixed 定位，放在带 overflow 的表格里也不会被裁掉。
import { ReactNode, useEffect, useRef, useState } from "react";

export type MenuItem = { key: string; label: ReactNode; onClick: () => void; danger?: boolean; disabled?: boolean; divider?: boolean };

export default function MenuButton({ items, label, children }: { items: MenuItem[]; label: string; children: ReactNode }) {
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !btn.current?.contains(t)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [pos]);

  const toggle = () => {
    if (pos) return setPos(null);
    const r = btn.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
  };

  return (
    <>
      <button ref={btn} type="button" className="mp-iconb" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={!!pos} onClick={toggle}>
        {children}
      </button>
      {pos && (
        <div ref={menu} className="mp-menu" role="menu" style={{ top: pos.top, right: pos.right }}>
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              className={`${item.danger ? "red" : ""}${item.divider ? " div" : ""}`}
              onClick={() => {
                setPos(null);
                item.onClick();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
