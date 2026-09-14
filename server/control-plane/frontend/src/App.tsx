import type { ReactNode } from "react";
import { Navigate, NavLink, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth";
import LoginPage from "./pages/LoginPage";
import OperatorsPage from "./pages/OperatorsPage";
import OperatorDetailPage from "./pages/OperatorDetailPage";
import SettingsPage from "./pages/SettingsPage";
import UsagePage from "./pages/UsagePage";
import NodeDetailPage from "./pages/NodeDetailPage";
import ResourcesPage from "./pages/ResourcesPage";
import ClientReleasesPage from "./pages/ClientReleasesPage";
import ClientLogsPage from "./pages/ClientLogsPage";
import ServiceLogPage from "./pages/ServiceLogPage";
import CompliancePage from "./pages/CompliancePage";
import { IconBrand, IconBox, IconDownload, IconLogout, IconServer, IconSettings, IconStop, IconUsage, IconUsers } from "./icons";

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
            <div className="brand-sub">Beatrice</div>
          </span>
        </div>
        <div className="nav-label">管理</div>
        <nav>
          <NavLink to="/operators">
            <IconUsers />
            账号
          </NavLink>
          <NavLink to="/usage">
            <IconUsage />
            用量
          </NavLink>
          <NavLink to="/compliance">
            <IconStop />
            合规审查
          </NavLink>
          <NavLink to="/resources">
            <IconServer />
            资源
          </NavLink>
          <NavLink to="/client-releases">
            <IconBox />
            发版
          </NavLink>
          <NavLink to="/client-logs">
            <IconDownload />
            客户端日志
          </NavLink>
          <NavLink to="/service-logs">
            <IconServer />
            服务日志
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
      <Route path="/" element={<Navigate to="/operators" replace />} />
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
        path="/nodes"
        element={
          <Private>
            <Navigate to="/resources" replace />
          </Private>
        }
      />
      <Route
        path="/nodes/:nodeId"
        element={
          <Private>
            <NodeDetailPage />
          </Private>
        }
      />
      <Route
        path="/compliance"
        element={
          <Private>
            <CompliancePage />
          </Private>
        }
      />
      <Route
        path="/resources"
        element={
          <Private>
            <ResourcesPage />
          </Private>
        }
      />
      <Route
        path="/client-releases"
        element={
          <Private>
            <ClientReleasesPage />
          </Private>
        }
      />
      <Route
        path="/client-logs"
        element={
          <Private>
            <ClientLogsPage />
          </Private>
        }
      />
      <Route
        path="/service-logs"
        element={
          <Private>
            <ServiceLogPage />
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
      <Route
        path="/usage"
        element={
          <Private>
            <UsagePage />
          </Private>
        }
      />
      <Route path="*" element={<Navigate to="/operators" replace />} />
    </Routes>
  );
}
