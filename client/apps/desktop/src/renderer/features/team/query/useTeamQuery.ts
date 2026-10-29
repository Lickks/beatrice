/**
 * 把 `useQuery` 包成「data / error / loading / refresh / setData」的形状，页面里原来的 state + 重拉写法
 * 换成缓存读写时不用重写调用处：`refresh` 重取、`setData` 乐观写进缓存（和别处共享同一份）。
 */
import { useQuery, type QueryKey, type UseQueryOptions } from '@tanstack/react-query';
import { useCallback, useRef, type Dispatch, type SetStateAction } from 'react';

import { teamQueryClient } from './client';

export function useTeamQuery<T>(options: UseQueryOptions<T, Error, T, QueryKey>, initial: T) {
  const fallback = useRef(initial).current;
  const query = useQuery(options, teamQueryClient);
  const { refetch } = query;
  const key = options.queryKey;
  const keyId = JSON.stringify(key);
  const refresh = useCallback(() => void refetch(), [refetch]);
  const setData: Dispatch<SetStateAction<T>> = useCallback(
    (value) =>
      void teamQueryClient.setQueryData<T>(key, (old) =>
        typeof value === 'function' ? (value as (prev: T) => T)(old ?? fallback) : value),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key 内容变了才换函数
    [keyId],
  );
  return { data: query.data ?? fallback, error: query.error, loading: query.isPending, refresh, setData };
}
