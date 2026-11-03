import { useState } from "react";
import { NavLink } from "react-router-dom";
import { useAuth } from "../auth";
import { listNodeRegistrations, rpc } from "../api";
import { effectiveTheme, toggleTheme, type Theme } from "../theme";
import { usePolling } from "../ui";
import { Icon } from "./icons";
import { NAV_GROUPS } from "./nav";

/** 导航项的名字（title 与 aria-label 共用）：有计数时附上计数说明。 */
function navName(label: string, c?: { n: number; tip: string }): string {
  return c && c.n > 0 ? `${label}，${c.tip}` : label;
}

/**
 * 左侧导航。节点的待批准数与合规的近 7 天命中数每 60 秒刷新，失败则不显示。
 * 窄屏（< 1000px）由 CSS 收成 56px 图标栏：只显示图标，计数变成右上角小标记。
 */
export function Sidebar({ onSearch, onLogout }: { onSearch: () => void; onLogout: () => void }) {
  const { token } = useAuth();
  const t = token ?? "";
  const [theme, setTheme] = useState<Theme>(effectiveTheme);

  const pending = usePolling(() => listNodeRegistrations(t).then((r) => r.length), () => 60_000, [t]);
  const hits = usePolling(
    () =>
      rpc<{ per_operator?: { recent_hits?: number }[] }>(t, "admin_compliance_overview", { days: 7 }).then((r) =>
        (r.per_operator ?? []).reduce((sum, o) => sum + (o.recent_hits ?? 0), 0)
      ),
    () => 60_000,
    [t]
  );
  const counts: Record<string, { n: number; tip: string }> = {
    nodes: { n: pending.error ? 0 : pending.data ?? 0, tip: `${pending.data ?? 0} 个节点等待批准` },
    compliance: { n: hits.error ? 0 : hits.data ?? 0, tip: `近 7 天 ${hits.data ?? 0} 次合规命中` },
  };

  return (
    <nav className="sidebar" aria-label="主导航">
      <div className="brand">
        <span className="brand-mark" aria-hidden>
          B
        </span>
        <span className="brand-name">Beatrice 管理端</span>
      </div>

      <button type="button" className="search-entry" onClick={onSearch} aria-label="搜索（Ctrl K）" title="搜索（Ctrl K）">
        <Icon name="search" />
        <span className="lbl">搜索</span>
        <kbd>Ctrl K</kbd>
      </button>

      {NAV_GROUPS.map((g, gi) => (
        <div className="nav-group" key={gi}>
          {g.title && <div className="nav-group-title">{g.title}</div>}
          {g.items.map((item) => {
            const c = item.badge ? counts[item.badge] : undefined;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                aria-label={navName(item.label, c)}
                title={navName(item.label, c)}
                className={({ isActive }) => `nav-item${isActive ? " is-active" : ""}`}
              >
                <Icon name={item.icon} />
                <span className="nav-label">{item.label}</span>
                {c && c.n > 0 && <span className="nav-count">{c.n}</span>}
              </NavLink>
            );
          })}
        </div>
      ))}

      <div className="sidebar-foot">
        <span className="foot-user">Admin</span>
        <div className="foot-actions">
          <button
            type="button"
            className="btn"
            aria-label={theme === "dark" ? "切换到浅色" : "切换到深色"}
            title="切换外观"
            onClick={() => setTheme(toggleTheme())}
          >
            <Icon name="theme" />
            <span className="lbl">{theme === "dark" ? "浅色" : "深色"}</span>
          </button>
          <button type="button" className="btn" aria-label="退出登录" title="退出登录" onClick={onLogout}>
            <Icon name="logout" />
            <span className="lbl">退出</span>
          </button>
        </div>
      </div>
    </nav>
  );
}
