/**
 * 在 Team 外壳、Solo 外壳（团队未读数）、任务弹出窗里各挂一次：提供 QueryClient，并把实时事件接到缓存失效上。
 */
import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useRef, type ReactNode } from 'react';

import { useAuth } from '@/contexts/AuthContext';

import { teamQueryClient } from './client';
import { useTeamRealtimeSync } from './realtime';

function RealtimeSync() {
  useTeamRealtimeSync();
  // 换账号后上一个人的缓存不能留着（缓存永不过期）
  const userId = useAuth().user?.id ?? null;
  const last = useRef(userId);
  useEffect(() => {
    if (last.current !== userId) {
      last.current = userId;
      teamQueryClient.clear();
    }
  }, [userId]);
  return null;
}

export function TeamQueryProvider({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={teamQueryClient}>
      <RealtimeSync />
      {children}
    </QueryClientProvider>
  );
}
