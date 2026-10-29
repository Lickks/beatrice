/**
 * 任务详情页的数据：任务本身、时间线（评论 + 动态）、运行、子任务、插话回执。
 * 收到和这个任务相关的实时事件就重取对应部分。
 * 时间线照 Multica 不分页，一次全取（服务端评论、动态各留最新 2000 条）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { decodeTeamError, teamApi } from '../../api';
import { useTeamEvents } from '../../events';
import type { TeamComment, TeamIssue, TeamRun, TeamSupplement, TimelineEntry } from '../types';
import { RUN_MESSAGES_EVENT } from './runMessages';
import { reuseEntries, upsertComment } from './timelineEdits';

interface TimelineResult {
  entries: TimelineEntry[];
}

export interface ChildrenResult {
  issues: TeamIssue[];
  groups: { stage: number | null; issue_ids: string[]; total: number; closed: number }[];
}

export function useIssueDetail(issueId: string) {
  const [issue, setIssue] = useState<TeamIssue | null>(null);
  const [notFound, setNotFound] = useState(false);
  /** 任务本身没取回来（不是 404）：页面显示「加载失败 · 重试」而不是一直画骨架 */
  const [loadFailed, setLoadFailed] = useState(false);
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  /** 时间线第一次取回来了（恢复滚动位置要等它） */
  const [timelineLoaded, setTimelineLoaded] = useState(false);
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
        setLoadFailed(false);
      })
      .catch((e) => {
        if (decodeTeamError(e).status === 404) setNotFound(true);
        else setLoadFailed(true);
      });
  }, [issueId]);
  const loadTimeline = useCallback(() => {
    teamApi
      .get<TimelineResult>(`/team/v1/issues/${issueId}/timeline`)
      .then((v) => setEntries((prev) => reuseEntries(prev, v.entries ?? [])))
      .catch(() => {})
      .finally(() => setTimelineLoaded(true));
  }, [issueId]);
  /** 发出 / 编辑后返回的评论直接并进时间线，不整条重取（实时事件随后的重取只做对账） */
  const addComment = useCallback((c: TeamComment) => setEntries((prev) => upsertComment(prev, c)), []);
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
    if (e.type.startsWith('run:') && e.type !== RUN_MESSAGES_EVENT && pIssueId === issueId) {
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
    loadFailed,
    entries,
    setEntries,
    addComment,
    timelineLoaded,
    runs,
    children,
    supplements,
    refresh,
    loadIssue,
    loadTimeline,
    loadRuns,
    loadChildren,
  };
}
