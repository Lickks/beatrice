import { Navigate, Outlet } from 'react-router-dom';

import { DesktopNotificationSync } from '@/components/notifications/DesktopNotificationSync';
import { useAuth } from '@/contexts/AuthContext';
import { TeamRealtimeSync } from '@/features/team/query/TeamQueryProvider';

export function ProtectedRoute() {
  const { canEnterApp, isInitializing, dataOwnerId } = useAuth();

  if (isInitializing) return null;
  if (!canEnterApp) return <Navigate to="/login" replace />;
  // Owner changes must remount the protected tree so transient New Maker
  // drafts and other route-local state cannot leak across data namespaces.
  // Team 实时同步、角落通知放在 key 外面：登录期间一直挂着，哪个页面（含隐藏侧栏的应用设置）都不漏事件。
  return (
    <>
      <TeamRealtimeSync />
      <DesktopNotificationSync />
      <Outlet key={dataOwnerId ?? 'signed-out'} />
    </>
  );
}
