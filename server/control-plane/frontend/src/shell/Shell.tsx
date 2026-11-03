import { useEffect, useState } from "react";
import { Outlet, useNavigate } from "react-router-dom";
import { useAuth } from "../auth";
import { ToastView } from "../ui";
import { CommandPalette } from "./CommandPalette";
import { OpsBand } from "./OpsBand";
import { Sidebar } from "./Sidebar";

/** 已登录外壳：登录失效横幅、左侧导航、主区、底部进行中带与结果提示、Ctrl K。 */
export function Shell() {
  const { expired, logout } = useAuth();
  const navigate = useNavigate();
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const doLogout = () => {
    logout();
    navigate("/login", { replace: true });
  };

  return (
    <div className="app">
      {expired && (
        <div className="auth-banner" role="alert">
          <span>■ 登录已失效</span>
          <button type="button" className="btn" onClick={doLogout}>
            重新登录
          </button>
        </div>
      )}
      <div className="app-body">
        <Sidebar onSearch={() => setPaletteOpen(true)} onLogout={doLogout} />
        <div className="main">
          <main className="content">
            <Outlet />
          </main>
          <div className="bottom-stack">
            <ToastView />
            <OpsBand />
          </div>
        </div>
      </div>
      {paletteOpen && <CommandPalette onClose={() => setPaletteOpen(false)} />}
    </div>
  );
}
