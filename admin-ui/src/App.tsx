import type { ReactNode } from "react";
import { Navigate, NavLink, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth";
import LoginPage from "./pages/LoginPage";
import OperatorsPage from "./pages/OperatorsPage";
import OperatorDetailPage from "./pages/OperatorDetailPage";
import AuditPage from "./pages/AuditPage";
import SettingsPage from "./pages/SettingsPage";

function Shell({ children }: { children: ReactNode }) {
  const { logout } = useAuth();
  return (
    <div className="layout">
      <aside className="side">
        <h1>AWB Admin</h1>
        <nav>
          <NavLink to="/" end>
            账号
          </NavLink>
          <NavLink to="/settings">设置</NavLink>
          <NavLink to="/audit">审计</NavLink>
        </nav>
        <div style={{ marginTop: "2rem" }}>
          <button className="secondary" onClick={logout}>
            退出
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
