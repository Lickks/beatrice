import type { ReactNode } from "react";
import {
  Navigate,
  Route,
  RouterProvider,
  createBrowserRouter,
  createRoutesFromElements,
  useLocation,
} from "react-router-dom";
import { useAuth } from "./auth";
import { Shell } from "./shell/Shell";
import { LoginPage } from "./pages/login/LoginPage";
import { OverviewPage } from "./pages/overview/OverviewPage";
import { OperatorsPage } from "./pages/operators/OperatorsPage";
import { OperatorDetailPage } from "./pages/operators/OperatorDetailPage";
import { TeamSpacesPage } from "./pages/teams/TeamSpacesPage";
import { TeamSpaceDetailPage } from "./pages/teams/TeamSpaceDetailPage";
import { NodesPage } from "./pages/nodes/NodesPage";
import { NodeDetailPage } from "./pages/nodes/NodeDetailPage";
import { UpgradesPage } from "./pages/upgrades/UpgradesPage";
import { ModelsPage } from "./pages/models/ModelsPage";
import { ModelGroupsPage } from "./pages/model-groups/ModelGroupsPage";
import { QuotasPage } from "./pages/quotas/QuotasPage";
import { UsagePage } from "./pages/usage/UsagePage";
import { CompliancePage } from "./pages/compliance/CompliancePage";
import { LogsPage } from "./pages/logs/LogsPage";
import { ClientReleasesPage } from "./pages/releases/ClientReleasesPage";
import { SettingsPage } from "./pages/settings/SettingsPage";

/** 没有凭证就去登录页，并记住原地址。 */
function RequireAuth({ children }: { children: ReactNode }) {
  const { token } = useAuth();
  const location = useLocation();
  if (!token) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }
  return <>{children}</>;
}

/** 已登录再进登录页：回到登录前的地址（默认 /）。 */
function LoginRoute() {
  const { token } = useAuth();
  const location = useLocation();
  if (token) {
    const from = (location.state as { from?: string } | null)?.from ?? "/";
    return <Navigate to={from} replace />;
  }
  return <LoginPage />;
}

/** 旧地址重定向，保留查询串。 */
function Legacy({ to }: { to: string }) {
  const location = useLocation();
  return <Navigate to={{ pathname: to, search: location.search }} replace />;
}

// data router：useBlocker（有未保存修改时拦截离开）需要它。basename 固定为 /admin。
const router = createBrowserRouter(
  createRoutesFromElements(
    <>
      <Route path="/login" element={<LoginRoute />} />
      <Route
        element={
          <RequireAuth>
            <Shell />
          </RequireAuth>
        }
      >
        <Route path="/" element={<Navigate to="/overview" replace />} />
        <Route path="/overview" element={<OverviewPage />} />
        <Route path="/operators" element={<OperatorsPage />} />
        <Route path="/operators/:id" element={<OperatorDetailPage />} />
        <Route path="/teams" element={<TeamSpacesPage />} />
        <Route path="/teams/:spaceId" element={<TeamSpaceDetailPage />} />
        <Route path="/nodes" element={<NodesPage />} />
        <Route path="/nodes/:nodeId" element={<NodeDetailPage />} />
        <Route path="/upgrades" element={<UpgradesPage />} />
        <Route path="/models" element={<ModelsPage />} />
        <Route path="/model-groups" element={<ModelGroupsPage />} />
        <Route path="/quotas" element={<QuotasPage />} />
        <Route path="/usage" element={<UsagePage />} />
        <Route path="/compliance" element={<CompliancePage />} />
        <Route path="/logs" element={<LogsPage />} />
        <Route path="/client-releases" element={<ClientReleasesPage />} />
        <Route path="/settings" element={<SettingsPage />} />

        <Route path="/resources" element={<Legacy to="/nodes" />} />
        <Route path="/node-upgrades" element={<Legacy to="/upgrades" />} />
        <Route path="/client-logs" element={<Legacy to="/logs" />} />
        <Route path="/service-logs" element={<Legacy to="/logs" />} />
        <Route path="*" element={<Navigate to="/overview" replace />} />
      </Route>
    </>
  ),
  { basename: "/admin" }
);

export function App() {
  return <RouterProvider router={router} />;
}
