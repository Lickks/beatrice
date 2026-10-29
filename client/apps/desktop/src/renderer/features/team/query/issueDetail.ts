/**
 * 任务详情页的 key 工厂和 queryOptions（照 Multica packages/core/issues/queries.ts：详情、时间线、运行各一份缓存）。
 *
 * key 形状 `["issue-detail", issueId, "detail" | "timeline" | "runs" | "children" | "deliverables" | "duplicates" | "pull-requests" | "subscribers"]`，
 * 任务 id 全局唯一所以不带空间。运行详情单独 `["run-detail", runId]`。
 * 实时更新见 `issueDetailSync.ts`：详情按 revision 打补丁，时间线 / 运行按事件载荷增量写进缓存，其余失效重取。
 */
import { queryOptions } from '@tanstack/react-query';

import { decodeTeamError, teamApi } from '../api';
import type { Deliverables } from '../issues/detail/DeliverablesSection';
import { reuseEntries } from '../issues/detail/timelineEdits';
import type { ChildrenResult, TeamIssue, TeamRun, TimelineEntry } from '../issues/types';
import type { IssueSubscriber } from '../inbox/SubscribeButton';
import type { IssuePullRequests } from '../vcs/types';

const issuePath = (id: string) => `/team/v1/issues/${encodeURIComponent(id)}`;

export const issueDetailKeys = {
  all: (issueId: string) => ['issue-detail', issueId] as const,
  detail: (issueId: string) => ['issue-detail', issueId, 'detail'] as const,
  timeline: (issueId: string) => ['issue-detail', issueId, 'timeline'] as const,
  runs: (issueId: string) => ['issue-detail', issueId, 'runs'] as const,
  children: (issueId: string) => ['issue-detail', issueId, 'children'] as const,
  deliverables: (issueId: string) => ['issue-detail', issueId, 'deliverables'] as const,
  duplicates: (issueId: string) => ['issue-detail', issueId, 'duplicates'] as const,
  pullRequests: (issueId: string) => ['issue-detail', issueId, 'pull-requests'] as const,
  subscribers: (issueId: string) => ['issue-detail', issueId, 'subscribers'] as const,
};
export const runDetailKey = (runId: string) => ['run-detail', runId] as const;

/** 判断一个 key 是不是某类任务详情子缓存：`isDetailKey(key, 'children')` */
export const isDetailKey = (key: readonly unknown[], kind: string) => key[0] === 'issue-detail' && key[2] === kind;

/** 任务不存在（404）不重试，页面直接显示「已删除」 */
const retryUnlessNotFound = (count: number, error: unknown) => decodeTeamError(error).status !== 404 && count < 1;

export const issueDetailOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.detail(issueId),
    queryFn: () => teamApi.get<TeamIssue>(issuePath(issueId)),
    retry: retryUnlessNotFound,
    enabled: !!issueId,
  });

/** 时间线照 Multica 不分页，一次全取（服务端评论、动态各留最新 2000 条）；重取回来内容没变的条目沿用旧对象 */
export const issueTimelineOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.timeline(issueId),
    queryFn: async () => (await teamApi.get<{ entries: TimelineEntry[] }>(`${issuePath(issueId)}/timeline`))?.entries ?? [],
    structuralSharing: (old, next) => (Array.isArray(old) && Array.isArray(next) ? reuseEntries(old as TimelineEntry[], next as TimelineEntry[]) : next),
    enabled: !!issueId,
  });

/** 任务的全部运行，每行带插话回执（`supplements`），不用再逐个运行取 */
export const issueRunsOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.runs(issueId),
    queryFn: async () => {
      const v = await teamApi.get<TeamRun[]>(`${issuePath(issueId)}/runs`);
      return Array.isArray(v) ? v : [];
    },
    enabled: !!issueId,
  });

export const issueChildrenOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.children(issueId),
    queryFn: async () => (await teamApi.get<ChildrenResult>(`${issuePath(issueId)}/children`)) ?? { issues: [], groups: [] },
    enabled: !!issueId,
  });

export const issueDeliverablesOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.deliverables(issueId),
    queryFn: async (): Promise<Deliverables> => {
      const d = await teamApi.get<Deliverables>(`${issuePath(issueId)}/deliverables`);
      // 失败 / 停止的运行没交付出东西，它占的分支名不算交付物
      return { files: d?.files ?? [], branches: (d?.branches ?? []).filter((b) => b.status !== 'failed' && b.status !== 'cancelled') };
    },
    enabled: !!issueId,
  });

export interface IssueDuplicates {
  duplicate_of: TeamIssue | null;
  duplicates: TeamIssue[];
}
export const issueDuplicatesOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.duplicates(issueId),
    queryFn: async (): Promise<IssueDuplicates> => {
      const d = await teamApi.get<IssueDuplicates>(`${issuePath(issueId)}/duplicates`);
      return { duplicate_of: d?.duplicate_of ?? null, duplicates: d?.duplicates ?? [] };
    },
    enabled: !!issueId,
  });

export const issuePullRequestsOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.pullRequests(issueId),
    queryFn: () => teamApi.get<IssuePullRequests>(`${issuePath(issueId)}/pull-requests`),
    enabled: !!issueId,
  });

export const issueSubscribersOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.subscribers(issueId),
    queryFn: async () => {
      const v = await teamApi.get<IssueSubscriber[]>(`${issuePath(issueId)}/subscribers`);
      return Array.isArray(v) ? v : [];
    },
    enabled: !!issueId,
  });

/** 一次运行的详情（比列表多 `result_output`、`supplements`），执行记录弹窗用 */
export const runDetailOptions = (runId: string) =>
  queryOptions({
    queryKey: runDetailKey(runId),
    queryFn: () => teamApi.get<TeamRun>(`/team/v1/runs/${encodeURIComponent(runId)}`),
    enabled: !!runId,
  });
