import type { ReactNode } from "react";
import { Navigate, NavLink, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth";
import LoginPage from "./pages/LoginPage";
import DashboardPage from "./pages/DashboardPage";
import OperatorsPage from "./pages/OperatorsPage";
import OperatorDetailPage from "./pages/OperatorDetailPage";
import SettingsPage from "./pages/SettingsPage";
import { IconBrand, IconHome, IconLogout, IconSettings, IconUsers } from "./icons";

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
            <IconHome />
            概览
          </NavLink>
          <NavLink to="/operators">
            <IconUsers />
            账号
          </NavLink>
          <NavLink to="/settings">
            <IconSettings />
            设置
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
            <DashboardPage />
          </Private>
        }
      />
      <Route
        path="/operators"
        element={
          <Private>
            <OperatorsPage />
          </Private>
        }
      />
      <Route
        path="/operators/:name"
        element={
          <Private>
            <OperatorDetailPage />
          </Private>
        }
      />
      <Route
        path="/settings"
        element={
          <Private>
            <SettingsPage />
          </Private>
        }
      />
      {/* 审计已并入「概览」页的最近操作区，旧入口重定向 */}
      <Route path="/audit" element={<Navigate to="/" replace />} />
      {/* 连接包已并入账号详情，旧入口重定向 */}
      <Route path="/packs" element={<Navigate to="/operators" replace />} />
      <Route path="/tokens" element={<Navigate to="/operators" replace />} />
      <Route path="/sessions" element={<Navigate to="/operators" replace />} />
      <Route path="/processes" element={<Navigate to="/operators" replace />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
