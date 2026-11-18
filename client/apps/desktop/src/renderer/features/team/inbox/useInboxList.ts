/**
 * 收件箱列表数据（react-query，缓存见 `inboxListKeys`）：
 * - 收件箱：一次取全部
 * - 已归档：按组分页（`useInfiniteQuery`），筛选在服务端做，换筛选串就是另一份缓存；实时事件失效时按已翻的页数一起重取
 * - 已归档的筛选计数、深链接要的那一组（还没翻到）各自一份
 * 通知 / 任务 / 目标有变化由实时同步（`query/realtime.ts`）整个前缀失效，这里不订阅事件。
 * 已读、归档这类本地改动先 `patch` 原位改缓存，再由调用方失效重取对账。
 */
import { keepPreviousData, useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { teamApi } from '../api';
import { teamQueryClient } from '../query/client';
import { inboxKeys, inboxListKeys } from '../query/queries';
import type { InboxItem, InboxView } from './inboxModel';

/** 已归档的筛选计数（照 Multica archived/facets）：覆盖全部归档，不只已翻到的页 */
export interface ArchivedFacets {
  statuses: Record<string, number>;
  priorities: Record<string, number>;
  actors: Record<string, number>;
  types?: Record<string, number>;
  projects?: Record<string, number>;
  assignees?: Record<string, number>;
  labels?: Record<string, number>;
  due_dates?: Record<string, number>;
  actor_names: Record<string, string>;
  unread_count: number;
}

export interface ArchivedPage {
  items: InboxItem[];
  next_cursor: string | null;
  has_more: boolean;
}

/** 把「改一份通知数组」的函数套到缓存里的各种形状上：主列表（数组）、已归档分页（pages）、单查的一组（items）；别的（筛选计数）原样返回 */
export function mapInboxCache(old: unknown, fn: (items: InboxItem[]) => InboxItem[]): unknown {
  if (Array.isArray(old)) return fn(old as InboxItem[]);
  const o = old as { pages?: ArchivedPage[]; items?: InboxItem[] } | undefined;
  if (o && Array.isArray(o.pages)) return { ...o, pages: o.pages.map((p) => ({ ...p, items: fn(p.items ?? []) })) };
  if (o && Array.isArray(o.items)) return { ...o, items: fn(o.items) };
  return old;
}

/** 删除成功后先清本地旧行，再与服务端对账。实时连接断开时也生效。 */
export async function removeDeletedIssuesFromInbox(spaceId: string, issueIds: readonly string[]): Promise<void> {
  const inbox = { queryKey: inboxListKeys.all(spaceId) };
  const deleted = new Set(issueIds);
  await teamQueryClient.cancelQueries(inbox);
  teamQueryClient.setQueriesData(inbox, (old: unknown) =>
    mapInboxCache(old, (items) => items.filter((item) => !item.issue_id || !deleted.has(item.issue_id))));
  await Promise.all([
    teamQueryClient.invalidateQueries(inbox),
    teamQueryClient.invalidateQueries({ queryKey: inboxKeys.unreadSummary() }),
  ]);
}

const groupItems = (rs: Array<{ data?: ArchivedPage }>) => rs.flatMap((r) => r.data?.items ?? []);
const EMPTY: InboxItem[] = [];

export function useInboxList(spaceId: string, view: InboxView, archivedQuery: string, selectedKey: string, groupKeyOf: (i: InboxItem) => string) {
  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}/inbox`;
  const inbox = view !== 'archived';
  const snoozed = view === 'snoozed';
  const ready = !!spaceId;

  const main = useQuery(
    {
      queryKey: snoozed ? inboxListKeys.snoozed(spaceId) : inboxListKeys.main(spaceId),
      queryFn: async () => {
        const list = await teamApi.get<InboxItem[]>(snoozed ? `${base}/snoozed` : base);
        return Array.isArray(list) ? list : EMPTY;
      },
      enabled: ready && inbox,
    },
    teamQueryClient,
  );

  const archived = useInfiniteQuery(
    {
      queryKey: inboxListKeys.archived(spaceId, archivedQuery),
      queryFn: ({ pageParam }) =>
        teamApi.get<ArchivedPage>(`${base}/archived/page?${archivedQuery}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`),
      initialPageParam: null as string | null,
      getNextPageParam: (last) => last.next_cursor ?? undefined,
      // 换筛选时旧列表留着，新的到了再换（和之前一样不闪空）
      placeholderData: keepPreviousData,
      enabled: ready && !inbox,
    },
    teamQueryClient,
  );

  const facets = useQuery(
    {
      queryKey: inboxListKeys.facets(spaceId, archivedQuery),
      queryFn: () => teamApi.get<ArchivedFacets>(`${base}/archived/facets?${archivedQuery}`),
      select: (f) => (f?.statuses ? f : null),
      placeholderData: keepPreviousData,
      enabled: ready && !inbox,
    },
    teamQueryClient,
  );

  const pageItems = useMemo(() => archived.data?.pages.flatMap((p) => p.items ?? []) ?? EMPTY, [archived.data]);
  const baseItems = inbox ? (main.data ?? EMPTY) : pageItems;
  const loaded = inbox ? !main.isPending || main.isError : !archived.isPending || archived.isError;
  /** 第一页就没取到（不是取到了但为空）：页面要显示「加载失败 / 重试」，不能当成「收件箱为空」 */
  const loadError = inbox ? main.isError && !main.data : archived.isError && !archived.data;

  // 深链接（横幅、从任务页返回）到还没翻到的那组：单独查这一组并进列表。查过的组留着，换选中项不让它消失
  const [extraKeys, setExtraKeys] = useState<string[]>([]);
  const extra = useQueries(
    {
      queries: extraKeys.map((key) => ({
        queryKey: inboxListKeys.group(spaceId, key),
        queryFn: () => teamApi.get<ArchivedPage>(`${base}/archived/page?group_id=${encodeURIComponent(key)}`),
        enabled: !inbox,
      })),
      combine: groupItems,
    },
    teamQueryClient,
  );
  const raw = useMemo(() => {
    if (inbox || extra.length === 0) return baseItems;
    const seen = new Set(baseItems.map((i) => i.id));
    return [...baseItems, ...extra.filter((i) => !seen.has(i.id))];
  }, [inbox, baseItems, extra]);

  const needsGroup = !inbox && loaded && !!selectedKey && !extraKeys.includes(selectedKey) && !raw.some((i) => groupKeyOf(i) === selectedKey);
  useEffect(() => {
    if (needsGroup) setExtraKeys((keys) => (keys.includes(selectedKey) ? keys : [...keys, selectedKey]));
  }, [needsGroup, selectedKey]);

  const loadMore = useCallback(() => {
    if (archived.hasNextPage && !archived.isFetchingNextPage) void archived.fetchNextPage();
  }, [archived]);
  const retry = useCallback(
    () => void (inbox ? main.refetch() : archived.hasNextPage ? archived.fetchNextPage() : archived.refetch()),
    [inbox, main, archived],
  );
  const refresh = useCallback(() => void teamQueryClient.invalidateQueries({ queryKey: inboxListKeys.all(spaceId) }), [spaceId]);
  const patch = useCallback(
    (fn: (items: InboxItem[]) => InboxItem[]) =>
      void teamQueryClient.setQueriesData({ queryKey: inboxListKeys.all(spaceId) }, (old: unknown) => mapInboxCache(old, fn)),
    [spaceId],
  );
  const resetExtra = useCallback(() => setExtraKeys([]), []);

  return {
    raw,
    loaded,
    loadError,
    hasMore: !inbox && !!archived.hasNextPage,
    loadingMore: !inbox && archived.isFetchingNextPage,
    loadMoreError: !inbox && archived.isError,
    facets: inbox ? null : (facets.data ?? null),
    loadMore,
    retry,
    refresh,
    patch,
    resetExtra,
  };
}
