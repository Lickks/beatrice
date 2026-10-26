/**
 * 目标（第 32 项）：接口形状、状态外观、纯函数（分组、进度、走势点、按钮可见性、任务树）、列表钩子。
 * 接口见 server/control-plane/awb_cp/team/goals.py（契约 docs/plans/数字员工协作-契约.md 9.11）。
 */
import { useCallback, useEffect, useState } from 'react';

import { qs, teamApi } from '../api';
import { useTeamEvents } from '../events';
import type { ActorType, StatusCategory } from '../issues/types';

export const GOAL_STATUSES = ['planning', 'active', 'in_review', 'achieved', 'cancelled'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];
export type Comparator = 'gte' | 'lte' | 'eq';
export const COMPARATORS: Comparator[] = ['gte', 'lte', 'eq'];
export const COMPARATOR_SIGN: Record<Comparator, string> = { gte: '≥', lte: '≤', eq: '=' };

/**
 * 目标状态借任务状态圈和同语义的颜色（全界面一个状态一个颜色）：规划中 = 待办灰空圈，进行中 = 进行中橙半圈，
 * 待确认达成 = 待检查绿 3/4 圈，已达成 = 已完成蓝勾，已取消 = 灰叉。停滞另用阻塞红（GoalStalledTag）。
 */
export const GOAL_STATUS_LOOK: Record<GoalStatus, { category: StatusCategory; key: string; color: string }> = {
  planning: { category: 'unstarted', key: 'todo', color: '#6b7280' },
  active: { category: 'started', key: 'in_progress', color: '#f59e0b' },
  in_review: { category: 'started', key: 'in_review', color: '#22c55e' },
  achieved: { category: 'done', key: 'done', color: '#3b82f6' },
  cancelled: { category: 'closed', key: 'cancelled', color: '#6b7280' },
};

export interface KrChange {
  key_result_id?: string;
  name?: string;
  prev_value: number;
  value: number;
  evidence?: Evidence[];
  note?: string;
  actor_type?: ActorType;
  actor_id?: string;
  created_at?: string;
}

export type Evidence = { type: 'attachment'; id: string } | { type: 'ci'; url: string } | { type: 'comment'; id: string };

export interface GoalKeyResult {
  id: string;
  name: string;
  comparator: Comparator;
  target_value: number;
  current_value: number;
  start_value: number;
  unit: string;
  met: boolean;
  /** 详情接口才带：当前值每次变更（时间正序） */
  history?: KrChange[];
}

export interface TeamGoal {
  id: string;
  space_id: string;
  parent_id: string | null;
  title: string;
  description: string;
  status: GoalStatus;
  owner_type: 'employee' | 'squad';
  owner_id: string;
  owner_name: string;
  proposer_id: string;
  proposer_name: string;
  due_date: string | null;
  review_interval_seconds: number | null;
  stall_threshold: number;
  require_plan_confirm: boolean;
  plan: string;
  plan_submitted_at: string | null;
  plan_confirmed_at: string | null;
  stalled: boolean;
  stalled_at: string | null;
  unchanged_reviews: number;
  next_review_at: string | null;
  last_review_at: string | null;
  key_results: GoalKeyResult[];
  progress: { met: number; total: number };
  issue_count: number;
  created_at: string;
  updated_at: string;
}

export interface GoalIssue {
  id: string;
  identifier: string;
  title: string;
  status: string;
  status_name?: string;
  status_category?: StatusCategory | null;
  parent_id: string | null;
  creator_type: ActorType;
  creator_id: string;
  creator_name?: string;
  assignee_type: ActorType | null;
  assignee_id: string | null;
  assignee_name?: string;
}

export interface GoalUpdate {
  id: string;
  kind: 'report' | 'comment' | 'system';
  author_type: ActorType;
  author_id: string;
  author_name?: string;
  run_id?: string | null;
  content: string;
  achievements: string;
  next_steps: string;
  risks: string;
  decisions: string[];
  kr_changes: KrChange[];
  event: string;
  created_at: string;
}

export interface GoalUsage {
  cost_usd?: number;
  run_count?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  total_seconds?: number;
}

export interface GoalDetail extends TeamGoal {
  issues: GoalIssue[];
  sub_goals: TeamGoal[];
  updates: GoalUpdate[];
  usage: GoalUsage | null;
}

/** 按状态分组（规划中 → 进行中 → 待确认达成 → 已达成 → 已取消），空组不出；组内停滞的排前面，其余按更新时间倒序。 */
export function groupGoals(goals: TeamGoal[]): { status: GoalStatus; goals: TeamGoal[] }[] {
  return GOAL_STATUSES.map((status) => ({
    status,
    goals: goals
      .filter((g) => g.status === status)
      .sort((a, b) => Number(b.stalled) - Number(a.stalled) || (b.updated_at ?? '').localeCompare(a.updated_at ?? '')),
  })).filter((g) => g.goals.length > 0);
}

/** 达标的关键结果数 / 总数（服务端给了 progress 就用它）。 */
export function goalProgress(goal: Pick<TeamGoal, 'key_results' | 'progress'>): { met: number; total: number } {
  if (goal.progress) return goal.progress;
  const krs = goal.key_results ?? [];
  return { met: krs.filter((k) => k.met).length, total: krs.length };
}

/** 关键结果的走势：起点（第一次变更前的值，没有变更时是起始值）+ 每次变更后的值；只有一个点时画成平线。 */
export function krSeries(kr: Pick<GoalKeyResult, 'start_value' | 'current_value' | 'history'>): number[] {
  const history = kr.history ?? [];
  if (!history.length) return [kr.start_value, kr.current_value];
  return [history[0].prev_value ?? kr.start_value, ...history.map((h) => h.value)];
}

/**
 * 走势小图的折线点（SVG `points`）和目标值那条虚线的 y：纵轴同时容下走势和目标值，上下留 2px。
 * 目标值落在图外（全平）时取中线。
 */
export function sparkPoints(values: number[], target: number, width: number, height: number): { points: string; targetY: number } {
  const all = [...values, target];
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const pad = 2;
  const y = (v: number) => (hi === lo ? height / 2 : pad + (1 - (v - lo) / (hi - lo)) * (height - pad * 2));
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  const round = (n: number) => Math.round(n * 10) / 10;
  const points = values.map((v, i) => `${round(i * step)},${round(y(v))}`).join(' ');
  return { points, targetY: round(y(target)) };
}

export interface GoalActions {
  confirmPlan: boolean;
  achieve: boolean;
  reopen: boolean;
  cancel: boolean;
  unstall: boolean;
}

/**
 * 详情页头的操作按钮（和服务端权限同口径）：确认计划只给提出人；确认达成 / 退回 / 取消 / 解除停滞给提出人和团队空间
 * owner / admin。达成、取消之后什么都没有。
 */
export function goalActions(
  goal: Pick<TeamGoal, 'status' | 'stalled' | 'proposer_id'>,
  meId: string | undefined,
  role: string | undefined,
): GoalActions {
  const proposer = !!meId && meId === goal.proposer_id;
  const manager = proposer || role === 'owner' || role === 'admin';
  const open = goal.status !== 'achieved' && goal.status !== 'cancelled';
  return {
    confirmPlan: proposer && goal.status === 'planning',
    achieve: manager && (goal.status === 'active' || goal.status === 'in_review'),
    reopen: manager && goal.status === 'in_review',
    cancel: manager && open,
    unstall: manager && open && goal.stalled,
  };
}

export interface IssueNode {
  issue: GoalIssue;
  children: IssueNode[];
}

/** 任务树：父任务不在这个目标里的当根；顺序照接口给的。 */
export function buildIssueTree(issues: GoalIssue[]): IssueNode[] {
  const ids = new Set(issues.map((i) => i.id));
  const nodes = new Map(issues.map((i) => [i.id, { issue: i, children: [] as IssueNode[] }]));
  const roots: IssueNode[] = [];
  for (const issue of issues) {
    const node = nodes.get(issue.id)!;
    if (issue.parent_id && ids.has(issue.parent_id) && issue.parent_id !== issue.id) nodes.get(issue.parent_id)!.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/** 复盘间隔的预设（秒，null = 关）；默认每天。 */
export const REVIEW_INTERVALS: (number | null)[] = [3600, 6 * 3600, 86400, 7 * 86400, null];
export const DEFAULT_REVIEW_INTERVAL = 86400;

/** 「12.5 %」：值 + 单位（单位是 % 时不加空格）。 */
export function fmtValue(value: number, unit: string): string {
  const n = Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  if (!unit) return n;
  return unit === '%' ? `${n}%` : `${n} ${unit}`;
}

/** 团队空间的目标列表；收到 `goal:*` / `goal_update:created` / `goal_kr:changed` 或 reset 重取。 */
export function useGoals(spaceId: string, params: Record<string, string> = {}): { goals: TeamGoal[]; loaded: boolean; error: string; refresh: () => void } {
  const [goals, setGoals] = useState<TeamGoal[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const query = qs(params);
  const refresh = useCallback(() => {
    if (!spaceId) return;
    teamApi
      .get<TeamGoal[]>(`/team/v1/spaces/${spaceId}/goals${query}`)
      .then((list) => {
        setGoals(Array.isArray(list) ? list : []);
        setError('');
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoaded(true));
  }, [spaceId, query]);
  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    if (isGoalEvent(e.type) && (!e.space_id || e.space_id === spaceId)) refresh();
  });
  return { goals, loaded, error, refresh };
}

export const isGoalEvent = (type: string) =>
  type === 'reset' || type.startsWith('goal:') || type === 'goal_update:created' || type === 'goal_kr:changed';
