import type { ReactNode } from "react";
import { Navigate, NavLink, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth";
import LoginPage from "./pages/LoginPage";
import OperatorsPage from "./pages/OperatorsPage";
import OperatorDetailPage from "./pages/OperatorDetailPage";
import AuditPage from "./pages/AuditPage";
import SettingsPage from "./pages/SettingsPage";
import { IconAudit, IconBrand, IconLogout, IconSettings, IconUsers } from "./icons";

function Shell({ children }: { children: ReactNode }) {
  const { logout } = useAuth();
  return (
    <div className="layout">
      <aside className="side">
        <div className="brand">
          <span className="brand-mark">
            <IconBrand />
          </span>
          <span>
            <div className="brand-title">AWB 管理端</div>
            <div className="brand-sub">Agent Workbench</div>
          </span>
        </div>
        <div className="nav-label">管理</div>
        <nav>
          <NavLink to="/" end>
            <IconUsers />
            账号
          </NavLink>
          <NavLink to="/settings">
            <IconSettings />
            设置
          </NavLink>
          <NavLink to="/audit">
            <IconAudit />
            审计
          </NavLink>
        </nav>
        <div className="side-foot">
          <div className="who">已登录 · Admin</div>
          <button className="logout-btn" onClick={logout}>
            <IconLogout />
            退出登录
          </button>
        </div>
      </aside>
      <main className="main">{children}</main>
    </div>
  );
}

function Private({ children }: { children: ReactNode }) {
  const { token } = useAuth();
  if (!token) return <Navigate to="/login" replace />;
  return <Shell>{children}</Shell>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        path="/"
        element={
          <Private>
            <OperatorsPage />
          </Private>
        }
      />
      <Route path="/operators" element={<Navigate to="/" replace />} />
      <Route
        path="/operators/:name"
        element={
          <Private>
            <OperatorDetailPage />
          </Private>
        }
      />
      {/* 连接包已并入账号详情，旧入口重定向 */}
      <Route path="/packs" element={<Navigate to="/" replace />} />
      <Route
        path="/settings"
        element={
          <Private>
            <SettingsPage />
          </Private>
        }
      />
      <Route
        path="/audit"
        element={
          <Private>
            <AuditPage />
          </Private>
        }
      />
      <Route path="/tokens" element={<Navigate to="/" replace />} />
      <Route path="/sessions" element={<Navigate to="/" replace />} />
      <Route path="/processes" element={<Navigate to="/" replace />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
