/**
 * 任务详情页的数据：任务本身、时间线（评论 + 动态）、运行、子任务、插话回执。
 * 收到和这个任务相关的实时事件就重取对应部分。
 * 时间线分页：先取最近 50 个单元（一条动态或一整条讨论），loadMoreTimeline 用 next_before 往前翻；
 * 实时重取时按已加载的单元数整段重取，翻过的页不会丢。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { decodeTeamError, qs, teamApi } from '../../api';
import { useTeamEvents } from '../../events';
import type { TeamIssue, TeamRun, TeamSupplement, TimelineEntry } from '../types';

const TIMELINE_PAGE = 50;

interface TimelinePage {
  entries: TimelineEntry[];
  next_before?: string | null;
}

export interface ChildrenResult {
  issues: TeamIssue[];
  groups: { stage: number | null; issue_ids: string[]; total: number; closed: number }[];
}

export function useIssueDetail(issueId: string) {
  const [issue, setIssue] = useState<TeamIssue | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  /** 已加载的单元数（重取时整段取回） */
  const loaded = useRef(TIMELINE_PAGE);
  const [runs, setRuns] = useState<TeamRun[]>([]);
  const [children, setChildren] = useState<ChildrenResult>({ issues: [], groups: [] });
  /** comment_id → 插话回执（supplement:updated 实时更新） */
  const [supplements, setSupplements] = useState<Record<string, TeamSupplement>>({});
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const loadIssue = useCallback(() => {
    teamApi
      .get<TeamIssue>(`/team/v1/issues/${issueId}`)
      .then((v) => {
        setIssue(v);
        setNotFound(false);
      })
      .catch((e) => {
        if (decodeTeamError(e).status === 404) setNotFound(true);
      });
  }, [issueId]);
  const loadTimeline = useCallback(() => {
    teamApi
      .get<TimelinePage>(`/team/v1/issues/${issueId}/timeline${qs({ limit: loaded.current })}`)
      .then((v) => {
        setEntries(v.entries ?? []);
        setNextBefore(v.next_before ?? null);
      })
      .catch(() => {});
  }, [issueId]);
  const loadMoreTimeline = useCallback(() => {
    if (!nextBefore || loadingMore) return;
    setLoadingMore(true);
    teamApi
      .get<TimelinePage>(`/team/v1/issues/${issueId}/timeline${qs({ limit: TIMELINE_PAGE, before: nextBefore })}`)
      .then((v) => {
        loaded.current += TIMELINE_PAGE;
        setEntries((cur) => [...(v.entries ?? []), ...cur.filter((e) => !(v.entries ?? []).some((x) => x.id === e.id))]);
        setNextBefore(v.next_before ?? null);
      })
      .catch(() => {})
      .finally(() => setLoadingMore(false));
  }, [issueId, nextBefore, loadingMore]);
  const loadRuns = useCallback(() => {
    teamApi
      .get<TeamRun[]>(`/team/v1/issues/${issueId}/runs`)
      .then((v) => {
        const list = Array.isArray(v) ? v : [];
        setRuns(list);
        // 进行中的运行带回插话回执（刷新页面后也能看到送达状态）
        for (const r of list.filter((x) => x.status === 'running')) {
          teamApi
            .get<TeamRun>(`/team/v1/runs/${r.id}`)
            .then((d) =>
              setSupplements((m) => {
                const next = { ...m };
                for (const sup of d.supplements ?? []) next[sup.comment_id] ??= sup;
                return next;
              }),
            )
            .catch(() => {});
        }
      })
      .catch(() => setRuns([]));
  }, [issueId]);
  const loadChildren = useCallback(() => {
    teamApi
      .get<ChildrenResult>(`/team/v1/issues/${issueId}/children`)
      .then((v) => setChildren(v ?? { issues: [], groups: [] }))
      .catch(() => {});
  }, [issueId]);

  const refresh = useCallback(() => {
    loadIssue();
    loadTimeline();
    loadRuns();
    loadChildren();
  }, [loadIssue, loadTimeline, loadRuns, loadChildren]);

  useEffect(() => {
    setIssue(null);
    setEntries([]);
    setNextBefore(null);
    loaded.current = TIMELINE_PAGE;
    setRuns([]);
    setSupplements({});
    refresh();
  }, [refresh]);
  useEffect(
    () => () => {
      for (const t of Object.values(timers.current)) clearTimeout(t);
    },
    [],
  );

  /** 合并同一类重取（一次写入会连发几条事件） */
  const soon = (key: string, fn: () => void) => {
    clearTimeout(timers.current[key]);
    timers.current[key] = setTimeout(fn, 120);
  };

  useTeamEvents((e) => {
    if (e.type === 'reset') return refresh();
    const p = (e.payload ?? {}) as Record<string, unknown>;
    const pIssue = p.issue as { id?: string; parent_id?: string } | undefined;
    const pIssueId = (p.issue_id as string | undefined) ?? pIssue?.id;
    if (e.type === 'issue:deleted' && p.issue_id === issueId) return setNotFound(true);
    if (e.type.startsWith('issue:') || e.type === 'issue_labels:changed') {
      if (pIssueId === issueId) soon('issue', loadIssue);
      if (pIssue?.parent_id === issueId || e.type === 'issue:deleted') soon('children', loadChildren);
      return;
    }
    if (e.type.startsWith('comment:') || e.type.startsWith('reaction:') || e.type === 'activity:created') {
      if (pIssueId === issueId) {
        soon('timeline', loadTimeline);
        if (e.type.startsWith('reaction:')) soon('issue', loadIssue);
      }
      return;
    }
    if (e.type.startsWith('run:') && e.type !== 'run:message' && pIssueId === issueId) {
      soon('runs', loadRuns);
      return;
    }
    if (e.type === 'supplement:updated') {
      const sup = p as unknown as TeamSupplement;
      if (sup.comment_id) setSupplements((m) => ({ ...m, [sup.comment_id]: sup }));
    }
  });

  return {
    issue,
    setIssue,
    notFound,
    entries,
    runs,
    children,
    supplements,
    refresh,
    loadIssue,
    loadTimeline,
    loadRuns,
    hasMoreTimeline: Boolean(nextBefore),
    loadingMoreTimeline: loadingMore,
    loadMoreTimeline,
  };
}
