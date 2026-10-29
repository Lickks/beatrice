/**
 * Team 取数层的 QueryClient（照 Multica packages/core/query-client.ts）。
 * 数据只靠实时事件失效（staleTime 永不过期），窗口聚焦不重取，断网恢复才重取。
 *
 * 整个渲染进程共用 `teamQueryClient` 一份；hook 都显式传它，不依赖 Provider 是否在上层，
 * Solo 外壳、任务弹出窗、对话框的 portal 里取数都是同一份缓存。
 */
import { QueryClient } from '@tanstack/react-query';

export function createTeamQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: Infinity,
        gcTime: 10 * 60 * 1000,
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
        retry: 1,
      },
      mutations: { retry: false },
    },
  });
}

export const teamQueryClient = createTeamQueryClient();
