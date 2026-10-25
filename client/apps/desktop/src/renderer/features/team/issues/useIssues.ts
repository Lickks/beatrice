/**
 * 任务列表数据：`useIssues(spaceId, filters)`，收到 `issue:*` / `issue_labels:changed` / `reset` 时重取。
 * `scope` 给了就走「我的任务」接口（assigned / created / involved）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { qs, teamApi } from '../api';
import { useTeamEvents } from '../events';
import { latestFailedRun, type TeamIssue, type TeamRun } from './types';

/** 属性筛选的运算符（照 Multica PropertyFilterOp）：contains 比文本 / 链接，gt…lte 比数字，before / after 比日期 */
export type PropertyFilterOp = 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'before' | 'after';
/** 属性筛选的一个候选：字符串是等值（`__none__` = 没填），对象是运算符 */
export type PropertyFilterValue = string | { op: PropertyFilterOp; value: string };

export interface IssueFilters {
  status?: string[];
  status_category?: string[];
  priority?: string[];
  /** `member:<id>` / `employee:<id>` / `squad:<id>` / `none` */
  assignee?: string[];
  assignee_types?: string[];
  creator?: string[];
  /** 项目 id，可含 `none` */
  project?: string[];
  label?: string[];
  /** 父任务 id；`none` 只要顶层 */
  parent_id?: string;
  q?: string;
  /** 自定义属性：属性 id → 候选（同一属性 OR，不同属性 AND） */
  property?: Record<string, PropertyFilterValue[]>;
  /** `YYYY-MM-DD`，含两端 */
  created_from?: string;
  created_to?: string;
  updated_from?: string;
  updated_to?: string;
  /** 只要有数字员工正在运行的（照 Multica：只算 running） */
  working?: boolean;
  sort?: IssueSort;
  direction?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export type IssueSort =
  | 'position'
  | 'priority'
  | 'created_at'
  | 'updated_at'
  | 'due_date'
  | 'start_date'
  | 'title'
  | 'status'
  | `property:${string}`;

export type MyIssuesScope = 'assigned' | 'created' | 'involved';

export function issueQuery(filters: IssueFilters, scope?: MyIssuesScope): string {
  const join = (v?: string[]) => (v && v.length ? v.join(',') : undefined);
  const props = Object.entries(filters.property ?? {}).flatMap(([id, values]) =>
    values.map((v) =>
      typeof v === 'string'
        ? `&property=${encodeURIComponent(`${id}:${v}`)}`
        : `&property_op=${encodeURIComponent(`${id}:${v.op}:${v.value}`)}`,
    ),
  );
  const base = qs({
    scope,
    status: join(filters.status),
    status_category: join(filters.status_category),
    priority: join(filters.priority),
    assignee: join(filters.assignee),
    assignee_types: join(filters.assignee_types),
    creator: join(filters.creator),
    project: join(filters.project),
    label: join(filters.label),
    parent_id: filters.parent_id,
    q: filters.q?.trim() || undefined,
    created_from: filters.created_from,
    created_to: filters.created_to,
    updated_from: filters.updated_from,
    updated_to: filters.updated_to,
    working: filters.working || undefined,
    sort: filters.sort,
    direction: filters.direction,
    limit: filters.limit ?? 500,
    offset: filters.offset,
  });
  return base + props.join('');
}

const REFRESH = (type: string) => type === 'reset' || type.startsWith('issue:') || type === 'issue_labels:changed';

export function useIssues(
  spaceId: string,
  filters: IssueFilters,
  options: { scope?: MyIssuesScope; enabled?: boolean } = {},
): {
  issues: TeamIssue[];
  total: number;
  loading: boolean;
  error: string | null;
  refresh: () => void;
  /** 乐观更新：先改本地，服务端结果回来再以重取为准 */
  patchLocal: (id: string, patch: Partial<TeamIssue>) => void;
} {
  const { scope, enabled = true } = options;
  const query = issueQuery(filters, scope);
  const path = `/team/v1/spaces/${spaceId}/${scope ? 'my-issues' : 'issues'}${query}`;
  const [issues, setIssues] = useState<TeamIssue[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(() => {
    if (!spaceId || !enabled) return;
    const mine = ++seq.current;
    teamApi
      .get<{ issues: TeamIssue[]; total: number }>(path)
      .then((res) => {
        if (mine !== seq.current) return;
        setIssues(res.issues ?? []);
        setTotal(res.total ?? 0);
        setError(null);
      })
      .catch((e: unknown) => {
        if (mine === seq.current) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (mine === seq.current) setLoading(false);
      });
  }, [path, spaceId, enabled]);

  useEffect(() => {
    setLoading(true);
    refresh();
  }, [refresh]);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  useTeamEvents((e) => {
    if (e.space_id && e.space_id !== spaceId) return;
    if (!REFRESH(e.type)) return;
    // 同一批写入会连发好几条事件，合并成一次重取
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(refresh, 150);
  });

  const patchLocal = useCallback((id: string, patch: Partial<TeamIssue>) => {
    setIssues((list) => list.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  }, []);

  return { issues, total, loading, error, refresh, patchLocal };
}

/** 正在干活的数字员工：任务 id → 在跑的员工名字 / 在跑的运行，外加在跑的员工（去重）。 */
export interface WorkingRuns {
  byIssue: Map<string, string[]>;
  runsByIssue: Map<string, RunningRun[]>;
  employees: { id: string; name: string }[];
}

export interface RunningRun {
  issue_id: string | null;
  employee_id: string;
  employee_name: string;
  started_at?: string | null;
}

/**
 * 团队空间里 status=running 的运行（照 Multica：只算 running，排队 / 已派发不算，和 `working=true` 筛选同口径）。
 * 收到 `run:*` / `reset` 时重取（300ms 内合并）。
 */
export function useWorkingRuns(spaceId: string): WorkingRuns {
  const [runs, setRuns] = useState<RunningRun[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = useCallback(() => {
    if (!spaceId) return;
    teamApi
      .get<RunningRun[]>(`/team/v1/spaces/${spaceId}/runs?status=running&limit=500`)
      .then((r) => setRuns(Array.isArray(r) ? r : []))
      .catch(() => setRuns([]));
  }, [spaceId]);
  useEffect(load, [load]);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  useTeamEvents((e) => {
    if (e.space_id && e.space_id !== spaceId) return;
    if (e.type !== 'reset' && !e.type.startsWith('run:')) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(load, 300);
  });
  return useMemo(() => {
    const byIssue = new Map<string, string[]>();
    const runsByIssue = new Map<string, RunningRun[]>();
    const employees = new Map<string, string>();
    for (const r of runs) {
      employees.set(r.employee_id, r.employee_name);
      if (!r.issue_id) continue;
      const names = byIssue.get(r.issue_id) ?? [];
      if (!names.includes(r.employee_name)) names.push(r.employee_name);
      byIssue.set(r.issue_id, names);
      runsByIssue.set(r.issue_id, [...(runsByIssue.get(r.issue_id) ?? []), r]);
    }
    return { byIssue, runsByIssue, employees: [...employees].map(([id, name]) => ({ id, name })) };
  }, [runs]);
}

/**
 * 运行失败的任务（issue_id → 最近一次失败的运行）：取团队空间最近 500 次运行按任务分组，判定和详情页红条一样（latestFailedRun）。
 * 任务页卡片 / 行的「运行失败」、工具栏「运行失败 N」、项目详情的「N 条任务运行失败」都看它。运行换状态时重拉。
 */
export function useFailedRuns(spaceId: string): Map<string, TeamRun> {
  const [runs, setRuns] = useState<TeamRun[]>([]);
  const load = useCallback(() => {
    if (!spaceId) return;
    // ponytail: 只看最近 500 次运行，更早失败、之后没再跑过的任务会漏；要全量就让服务端按任务给最近一次运行
    teamApi
      .get<TeamRun[]>(`/team/v1/spaces/${spaceId}/runs?limit=500`)
      .then((r) => setRuns(Array.isArray(r) ? r : []))
      .catch(() => setRuns([]));
  }, [spaceId]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    // 只在运行换状态时重拉（run:message 是流式消息，太频繁）
    if (e.type === 'reset' || (e.type.startsWith('run:') && e.type !== 'run:message')) load();
  });
  return useMemo(() => {
    const byIssue = new Map<string, TeamRun[]>();
    for (const r of runs) if (r.issue_id) byIssue.set(r.issue_id, [...(byIssue.get(r.issue_id) ?? []), r]);
    const failed = new Map<string, TeamRun>();
    for (const [id, list] of byIssue) {
      const run = latestFailedRun(list);
      if (run) failed.set(id, run);
    }
    return failed;
  }, [runs]);
}
