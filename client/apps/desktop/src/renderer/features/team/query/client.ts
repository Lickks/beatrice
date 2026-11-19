/**
 * Team 取数层的 QueryClient（照 Multica packages/core/query-client.ts）。
 * 数据只靠实时事件失效（staleTime 永不过期），窗口聚焦不重取，断网恢复才重取。
 *
 * 整个渲染进程共用 `teamQueryClient` 一份；hook 都显式传它，不依赖 Provider 是否在上层，
 * Solo 外壳、任务弹出窗、对话框的 portal 里取数都是同一份缓存。
 */
import { notifyManager, QueryClient, type QueryFilters } from '@tanstack/react-query';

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

/** 保存前发出的首次请求可能仍在途中，先作废它，再重取打开的列表。 */
export async function refreshTeamQueries(filters: QueryFilters): Promise<void> {
  await teamQueryClient.cancelQueries(filters);
  await teamQueryClient.invalidateQueries(filters);
}

// 缓存变化默认用 setTimeout(0) 通知组件，会晚一个宏任务：拖拽松手后乐观改动要和松手同一帧显示，否则会先闪回旧位置。
// 改成微任务，仍然批量合并，但在浏览器绘制前就送到组件。
notifyManager.setScheduler((callback) => queueMicrotask(callback));
