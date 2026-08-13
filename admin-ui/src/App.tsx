import type { ReactNode } from "react";
import { Navigate, NavLink, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth";
import LoginPage from "./pages/LoginPage";
import DashboardPage from "./pages/DashboardPage";
import OperatorsPage from "./pages/OperatorsPage";
import OperatorDetailPage from "./pages/OperatorDetailPage";
import TokensPage from "./pages/TokensPage";
import PacksPage from "./pages/PacksPage";
import SessionsPage from "./pages/SessionsPage";
import AuditPage from "./pages/AuditPage";
import ProcessesPage from "./pages/ProcessesPage";

function Shell({ children }: { children: ReactNode }) {
  const { logout } = useAuth();
  return (
    <div className="layout">
      <aside className="side">
        <h1>AWB Admin</h1>
        <nav>
          <NavLink to="/" end>
            概览
          </NavLink>
          <NavLink to="/operators">账号</NavLink>
          <NavLink to="/tokens">Token</NavLink>
          <NavLink to="/packs">连接包</NavLink>
          <NavLink to="/sessions">会话</NavLink>
          <NavLink to="/audit">审计</NavLink>
          <NavLink to="/processes">进程</NavLink>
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
        path="/tokens"
        element={
          <Private>
            <TokensPage />
          </Private>
        }
      />
      <Route
        path="/packs"
        element={
          <Private>
            <PacksPage />
          </Private>
        }
      />
      <Route
        path="/sessions"
        element={
          <Private>
            <SessionsPage />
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
      <Route
        path="/processes"
        element={
          <Private>
            <ProcessesPage />
          </Private>
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
