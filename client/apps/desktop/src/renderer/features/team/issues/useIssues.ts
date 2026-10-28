/**
 * 任务列表数据：`useIssues(spaceId, filters)`，收到 `issue:*` / `issue_labels:changed` / `reset` 时重取。
 * `scope` 给了就走「我的任务」接口（all / assigned / created / involved）。不分组时一次最多 500 条；
 * 给了 `groupBy` 就按组分页（看板每列、列表每组各自滚到底加载更多，组的条数按服务端全量算）。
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
  /** 任务所属项目的状态（planned / in_progress / paused / completed / cancelled） */
  project_status?: string[];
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

export type MyIssuesScope = 'all' | 'assigned' | 'created' | 'involved';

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
    project_status: join(filters.project_status),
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

/** 筛选菜单每项的任务数：维度 → 选项值 → 条数（没有条数的选项不在里面，按 0 算） */
export type IssueFacets = Record<'status' | 'priority' | 'assignee' | 'creator' | 'project' | 'project_status' | 'label', Record<string, number>>;

/**
 * 筛选菜单每项的任务数（服务端 `issues/facets`：每一维去掉自己的条件，其余条件照常）。
 * `enabled` 为 false（菜单没打开）时不请求；打开后任务有变化会重取。
 */
export function useIssueFacets(spaceId: string, filters: IssueFilters, scope: MyIssuesScope | undefined, enabled: boolean): IssueFacets | null {
  const [facets, setFacets] = useState<IssueFacets | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seq = useRef(0);
  const path = `/team/v1/spaces/${spaceId}/issues/facets${issueQuery({ ...filters, sort: undefined, direction: undefined, offset: undefined }, scope)}`;
  const load = useCallback(() => {
    if (!spaceId || !enabled) return;
    const mine = ++seq.current;
    teamApi
      .get<{ facets: IssueFacets }>(path)
      .then((r) => mine === seq.current && setFacets(r.facets))
      .catch(() => mine === seq.current && setFacets(null));
  }, [path, spaceId, enabled]);
  useEffect(load, [load]);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  useTeamEvents((e) => {
    if (!enabled || (e.space_id && e.space_id !== spaceId) || !REFRESH(e.type)) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(load, 300);
  });
  return enabled ? facets : null;
}

const REFRESH = (type: string) => type === 'reset' || type.startsWith('issue:') || type === 'issue_labels:changed';

/** 按组分页时每组每页几条（照 Multica 的 50） */
export const GROUP_PAGE = 50;
/** 服务端一次最多给每组这么多条 */
const GROUP_MAX = 500;

/** 按组分页的状态：每组全量条数（服务端算）、各组翻到哪、正在翻哪几组 */
export interface GroupPaging {
  /** 这一组的全量条数；服务端没给这一组时为 undefined */
  total: (key: string) => number | undefined;
  hasMore: (key: string) => boolean;
  loading: (key: string) => boolean;
  loadMore: (key: string) => void;
}

interface Grouped {
  totals: Map<string, number>;
  loaded: Map<string, number>;
  hiddenTotal: number;
  hiddenStatuses: string[];
}

const NO_GROUPS: Grouped = { totals: new Map(), loaded: new Map(), hiddenTotal: 0, hiddenStatuses: [] };

export function useIssues(
  spaceId: string,
  filters: IssueFilters,
  options: {
    scope?: MyIssuesScope;
    enabled?: boolean;
    /**
     * 给了就按组分页（照 Multica 看板 / 列表的分组分支）：`status` / `assignee` / `project` / `property:<id>`。
     * 每组先取前 50 条，各组的条数按服务端全量算，`paging.loadMore(组)` 往后翻一页
     */
    groupBy?: string;
    /** 按组分页时不进任何组、只计数的状态（「显示」里隐藏的列） */
    hiddenStatuses?: string[];
  } = {},
): {
  issues: TeamIssue[];
  total: number;
  loading: boolean;
  error: string | null;
  refresh: () => void;
  /** 乐观更新：先改本地并作废在路上的重取，写入完成后的事件再重取为准 */
  patchLocal: (id: string, patch: Partial<TeamIssue>) => void;
  /** 按组分页时才有 */
  paging: GroupPaging | null;
  /** 按组分页时被隐藏的状态上有几条、是哪几个状态 */
  hidden: { total: number; statuses: string[] };
} {
  const { scope, enabled = true, groupBy } = options;
  const hiddenKey = (options.hiddenStatuses ?? []).join(',');
  const query = issueQuery(filters, scope);
  const base = `/team/v1/spaces/${spaceId}/${scope ? 'my-issues' : 'issues'}`;
  const path = `${base}${query}`;
  const [issues, setIssues] = useState<TeamIssue[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [grouped, setGrouped] = useState<Grouped>(NO_GROUPS);
  const [loadingGroups, setLoadingGroups] = useState<Set<string>>(new Set());
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 重取时每组至少取到已经翻到的条数（不把翻过的页收回去）；换了筛选 / 分组就从第一页开始 */
  const perGroup = useRef(GROUP_PAGE);
  const shape = `${path}|${groupBy ?? ''}|${hiddenKey}`;
  const lastShape = useRef(shape);
  if (lastShape.current !== shape) {
    lastShape.current = shape;
    perGroup.current = GROUP_PAGE;
  }
  const groupQuery = groupBy
    ? `&${qs({ group_by: groupBy, hidden_status: hiddenKey || undefined }).slice(1)}`
    : '';

  const refresh = useCallback(() => {
    if (!spaceId || !enabled) return;
    const mine = ++seq.current;
    const url = groupBy ? `${path}${groupQuery}&per_group=${perGroup.current}` : path;
    teamApi
      .get<{ issues: TeamIssue[]; total: number; groups?: { key: string; total: number }[]; hidden_total?: number;
        hidden_statuses?: string[] }>(url)
      .then((res) => {
        if (mine !== seq.current) return;
        setIssues(res.issues ?? []);
        setTotal(res.total ?? 0);
        if (groupBy) {
          const totals = new Map((res.groups ?? []).map((g) => [g.key, g.total]));
          const loaded = new Map([...totals].map(([k, n]) => [k, Math.min(n, perGroup.current)]));
          setGrouped({ totals, loaded, hiddenTotal: res.hidden_total ?? 0, hiddenStatuses: res.hidden_statuses ?? [] });
        } else setGrouped(NO_GROUPS);
        setLoadingGroups(new Set());
        setError(null);
      })
      .catch((e: unknown) => {
        if (mine === seq.current) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (mine === seq.current) setLoading(false);
      });
  }, [path, groupQuery, groupBy, spaceId, enabled]);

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
    // 乐观改动之后，在路上的重取（写入前发出的）和排队中的事件重取都会带回旧数据把改动冲回去，作废它们；
    // 写入完成的事件会再触发一次重取
    ++seq.current;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setIssues((list) => list.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  }, []);

  const loadMore = useCallback(
    (key: string) => {
      const offset = grouped.loaded.get(key) ?? 0;
      if (!groupBy || loadingGroups.has(key) || offset >= (grouped.totals.get(key) ?? 0)) return;
      const mine = seq.current;
      setLoadingGroups((s) => new Set(s).add(key));
      const url = `${base}${issueQuery({ ...filters, limit: GROUP_PAGE, offset }, scope)}${groupQuery}&${qs({ group: key }).slice(1)}`;
      teamApi
        .get<{ issues: TeamIssue[]; total: number }>(url)
        .then((res) => {
          if (mine !== seq.current) return;
          const page = res.issues ?? [];
          setIssues((list) => {
            const seen = new Set(list.map((i) => i.id));
            return [...list, ...page.filter((i) => !seen.has(i.id))];
          });
          // ponytail: 重取时按翻得最深的那组给每组都取这么多（最多 500）；要每组各取各的就让服务端收按组的条数
          perGroup.current = Math.min(GROUP_MAX, Math.max(perGroup.current, offset + page.length));
          setGrouped((g) => ({
            ...g,
            loaded: new Map(g.loaded).set(key, offset + page.length),
            totals: new Map(g.totals).set(key, res.total ?? g.totals.get(key) ?? 0),
          }));
        })
        .catch((e: unknown) => {
          if (mine === seq.current) setError(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          setLoadingGroups((s) => {
            const next = new Set(s);
            next.delete(key);
            return next;
          });
        });
    },
    [base, filters, scope, groupBy, groupQuery, grouped, loadingGroups],
  );

  const paging = useMemo<GroupPaging | null>(
    () =>
      groupBy
        ? {
            total: (key) => grouped.totals.get(key),
            hasMore: (key) => (grouped.loaded.get(key) ?? 0) < (grouped.totals.get(key) ?? 0),
            loading: (key) => loadingGroups.has(key),
            loadMore,
          }
        : null,
    [groupBy, grouped, loadingGroups, loadMore],
  );

  return {
    issues,
    total,
    loading,
    error,
    refresh,
    patchLocal,
    paging,
    hidden: { total: grouped.hiddenTotal, statuses: grouped.hiddenStatuses },
  };
}

/**
 * 正在干活的数字员工：任务 id → 在跑的员工名字 / 在跑的运行，外加在跑的员工（去重）。
 * `activityByIssue` 是每条任务上在跑 + 排队的运行（在跑的在前），给「工作中」悬停卡和排队徽标用；
 * 「工作中」筛选 / 计数只看 `byIssue` / `runsByIssue` / `employees`，不含排队的。
 */
export interface WorkingRuns {
  byIssue: Map<string, string[]>;
  runsByIssue: Map<string, RunningRun[]>;
  activityByIssue: Map<string, RunningRun[]>;
  employees: { id: string; name: string }[];
}

export interface RunningRun {
  id?: string;
  issue_id: string | null;
  employee_id: string;
  employee_name: string;
  status?: string;
  created_at?: string;
  started_at?: string | null;
}

/** 悬停卡里的两种状态：在跑 = 正在工作，排队 / 已派发 = 排队中（延后重试 / 等本地目录的不列） */
export function activityState(run: Pick<RunningRun, 'status'>): 'running' | 'queued' | null {
  if (run.status === undefined || run.status === 'running') return 'running';
  return run.status === 'queued' || run.status === 'dispatched' ? 'queued' : null;
}

/**
 * 团队空间里在跑 / 排队的运行（`status=active`）：`byIssue` 等只算 running（照 Multica，排队 / 已派发不算，
 * 和 `working=true` 筛选同口径），排队的另放 `activityByIssue`。收到 `run:*` / `reset` 时重取（300ms 内合并）。
 */
export function useWorkingRuns(spaceId: string): WorkingRuns {
  const [runs, setRuns] = useState<RunningRun[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = useCallback(() => {
    if (!spaceId) return;
    teamApi
      .get<RunningRun[]>(`/team/v1/spaces/${spaceId}/runs?status=active&limit=500`)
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
    const activityByIssue = new Map<string, RunningRun[]>();
    const employees = new Map<string, string>();
    const shown = [...runs].sort((a, b) => Number(activityState(a) === 'queued') - Number(activityState(b) === 'queued'));
    for (const r of shown) {
      const state = activityState(r);
      if (!state) continue;
      if (state === 'running') employees.set(r.employee_id, r.employee_name);
      if (!r.issue_id) continue;
      activityByIssue.set(r.issue_id, [...(activityByIssue.get(r.issue_id) ?? []), r]);
      if (state !== 'running') continue;
      const names = byIssue.get(r.issue_id) ?? [];
      if (!names.includes(r.employee_name)) names.push(r.employee_name);
      byIssue.set(r.issue_id, names);
      runsByIssue.set(r.issue_id, [...(runsByIssue.get(r.issue_id) ?? []), r]);
    }
    return { byIssue, runsByIssue, activityByIssue, employees: [...employees].map(([id, name]) => ({ id, name })) };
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
