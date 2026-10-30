/**
 * 目标（第 32 项）：接口形状、状态外观、纯函数（分组、进度、走势点、按钮可见性、任务树）、列表钩子。
 * 接口见 server/control-plane/awb_cp/team/goals.py（契约 docs/plans/数字员工协作-契约.md 9.11）。
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';

import { qs } from '../api';
import type { ActorType, StatusCategory } from '../issues/types';
import { teamQueryClient } from '../query/client';
import { goalListOptions } from '../query/pageQueries';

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

export type PauseReason = 'budget' | 'failures' | 'deadline' | 'protected_paths' | 'question';

/** 暂停时服务端附的现场；字段按 pause_reason 分，其余为空 */
export interface PauseDetail {
  used?: number;
  budget?: number;
  count?: number;
  limit?: number;
  last_failure?: string;
  due_date?: string;
  files?: string[];
  issue_id?: string;
  issue_identifier?: string;
  run_id?: string;
  question?: string;
  asked_by_run?: string;
  employee_id?: string;
}

export type CheckState = 'pending' | 'running' | 'passed' | 'failed' | 'error';

export interface GoalCheck {
  id: string;
  goal_id: string;
  kind: 'command' | 'manual';
  name: string;
  command: string;
  project_id: string | null;
  project_name: string;
  timeout_seconds: number | null;
  state: CheckState;
  exit_code: number | null;
  output: string;
  ref: string;
  checked_at: string | null;
  confirmed_by: string | null;
  confirmed_by_name: string;
  confirmed_at: string | null;
  position: number;
  created_at: string;
  updated_at: string;
}

export type MergeRequestState = 'pending' | 'merging' | 'merged' | 'rejected' | 'failed' | 'open';

export interface GoalMergeRequest {
  id: string;
  goal_id: string;
  issue_id: string;
  issue_identifier: string;
  issue_title: string;
  project_id: string;
  project_name: string;
  employee_id: string;
  employee_name: string;
  source_branch: string;
  target_branch: string;
  title: string;
  description: string;
  mr_iid: number | null;
  mr_url: string;
  state: MergeRequestState;
  error: string;
  reason: string;
  decided_by: string | null;
  decided_by_name: string;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContractVersion {
  id: string;
  version: number;
  snapshot: Record<string, unknown>;
  changed: string[];
  author_type: ActorType;
  author_id: string;
  author_name: string;
  created_at: string;
}

export type MergeProtectionState = 'protected' | 'unprotected' | 'unknown' | 'no_connection' | 'not_git';

export interface MergeProtection {
  project_id: string;
  project_name: string;
  state: MergeProtectionState;
  detail: string;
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
  /** 只算关键结果 */
  progress: { met: number; total: number };
  /** 关键结果达标数 + 检查通过数 / 两者总数 */
  done_progress: { met: number; total: number };
  scope: string;
  scope_project_ids: string[];
  scope_projects: { id: string; name: string }[];
  constraints: string;
  protected_paths: string[];
  token_budget: number | null;
  fail_limit: number | null;
  stop_when: string;
  /** null = 不限 */
  ssh_hosts: string[] | null;
  require_merge_approval: boolean;
  paused: boolean;
  paused_at: string | null;
  pause_reason: PauseReason | null;
  pause_detail: PauseDetail | null;
  consecutive_failures: number;
  contract_version: number;
  checks_running: boolean;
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
  /** 试过、放弃的方案 */
  abandoned?: string;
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
  checks: GoalCheck[];
  merge_requests: GoalMergeRequest[];
}

export const usageTokens = (usage: GoalUsage | null | undefined): number =>
  usage ? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.cache_read_tokens ?? 0) + (usage.cache_creation_tokens ?? 0) : 0;

/** 按状态分组（规划中 → 进行中 → 待确认达成 → 已达成 → 已取消），空组不出；组内停滞的排前面，其余按更新时间倒序。 */
export function groupGoals(goals: TeamGoal[]): { status: GoalStatus; goals: TeamGoal[] }[] {
  return GOAL_STATUSES.map((status) => ({
    status,
    goals: goals
      .filter((g) => g.status === status)
      .sort((a, b) => Number(b.stalled) - Number(a.stalled) || (b.updated_at ?? '').localeCompare(a.updated_at ?? '')),
  })).filter((g) => g.goals.length > 0);
}

/** 完成条件（关键结果 + 检查）达成数 / 总数，用服务端算好的 done_progress。 */
export function goalProgress(goal: Pick<TeamGoal, 'done_progress'>): { met: number; total: number } {
  return goal.done_progress;
}

/** 自主档位：两个布尔的三种常见组合；第四种（要确认计划、不要合并审批）按「计划要我确认」显示。 */
/** 服务端「委托单已修改」那条时间线的内容是 `v<版本>: <字段>, <字段>`（goals.py ``contract_changed``）。 */
export function parseContractUpdate(content: string): { version: number; fields: string[] } | null {
  const m = /^v(\d+): (.+)$/.exec(content.trim());
  return m ? { version: Number(m[1]), fields: m[2].split(',').map((f) => f.trim()).filter(Boolean) } : null;
}

export const AUTONOMY_LEVELS = ['confirm_plan', 'confirm_merge', 'full'] as const;
export type Autonomy = (typeof AUTONOMY_LEVELS)[number];

export function autonomyOf(goal: Pick<TeamGoal, 'require_plan_confirm' | 'require_merge_approval'>): Autonomy {
  if (goal.require_plan_confirm) return 'confirm_plan';
  return goal.require_merge_approval ? 'confirm_merge' : 'full';
}

export function autonomyFlags(level: Autonomy): { require_plan_confirm: boolean; require_merge_approval: boolean } {
  return { require_plan_confirm: level === 'confirm_plan', require_merge_approval: level !== 'full' };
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
  /** 改委托单、增删改检查、批 / 驳合并请求 */
  manage: boolean;
  /** 立即复核（目标已开工才有意义） */
  runChecks: boolean;
  resume: boolean;
}

/**
 * 详情页头的操作按钮（和服务端权限同口径）：确认计划只给提出人；确认达成 / 退回 / 取消 / 解除停滞 / 继续 / 改委托单给提出人和团队空间
 * owner / admin。达成、取消之后什么都没有。
 */
export function goalActions(
  goal: Pick<TeamGoal, 'status' | 'stalled' | 'proposer_id' | 'paused'>,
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
    manage: manager && open,
    runChecks: manager && (goal.status === 'active' || goal.status === 'in_review'),
    resume: manager && open && goal.paused,
  };
}

export interface KrDraft {
  name: string;
  comparator: Comparator;
  target: string;
  current: string;
  unit: string;
}

export interface CheckDraft {
  kind: 'command' | 'manual';
  name: string;
  command: string;
  projectId: string;
  /** 秒；空 = 用服务端默认 */
  timeout: string;
}

export const emptyKr = (): KrDraft => ({ name: '', comparator: 'gte', target: '', current: '', unit: '' });
export const emptyCheck = (kind: CheckDraft['kind'] = 'command'): CheckDraft => ({ kind, name: '', command: '', projectId: '', timeout: '' });

const blankKr = (k: KrDraft) => !k.name.trim() && !k.target.trim() && !k.current.trim() && !k.unit.trim();
const blankCheck = (c: CheckDraft) => !c.name.trim() && !c.command.trim();
const toNum = (s: string) => (s.trim() === '' ? NaN : Number(s));

export const krDraftValid = (k: KrDraft) =>
  !!k.name.trim() && Number.isFinite(toNum(k.target)) && (k.current.trim() === '' || Number.isFinite(toNum(k.current)));

export function checkDraftValid(c: CheckDraft): boolean {
  if (!c.name.trim()) return false;
  const t = c.timeout.trim();
  if (t !== '' && !(Number.isInteger(Number(t)) && Number(t) >= 1 && Number(t) <= 3600)) return false;
  return c.kind === 'manual' || (!!c.command.trim() && !!c.projectId);
}

/** 提交给服务端的检查（人工型不带命令 / 项目） */
export function checkInputOf(c: CheckDraft) {
  const timeout = c.timeout.trim();
  return {
    kind: c.kind,
    name: c.name.trim(),
    ...(c.kind === 'command' ? { command: c.command.trim(), project_id: c.projectId } : {}),
    ...(c.kind === 'command' && timeout ? { timeout_seconds: Number(timeout) } : {}),
  };
}

/**
 * 新建时完成条件的前端门禁：写了一半的行不放行；档位不是「计划要我确认」时至少要一条（关键结果或检查）。
 * 空行不算。
 */
export function doneConditionIssue(level: Autonomy, krs: KrDraft[], checks: CheckDraft[]): 'invalid' | 'required' | null {
  const filledKrs = krs.filter((k) => !blankKr(k));
  const filledChecks = checks.filter((c) => !blankCheck(c));
  if (!filledKrs.every(krDraftValid) || !filledChecks.every(checkDraftValid)) return 'invalid';
  if (level !== 'confirm_plan' && filledKrs.length + filledChecks.length === 0) return 'required';
  return null;
}

export const filledKrs = (krs: KrDraft[]) => krs.filter((k) => !blankKr(k));
export const filledChecks = (checks: CheckDraft[]) => checks.filter((c) => !blankCheck(c));

export interface ContractDraft {
  scope: string;
  scopeProjectIds: string[];
  constraints: string;
  protectedPaths: string[];
  tokenBudget: string;
  failLimit: string;
  stopWhen: string;
  limitSsh: boolean;
  sshHosts: string[];
}

export const DEFAULT_FAIL_LIMIT = 3;

export const emptyContractDraft = (): ContractDraft => ({
  scope: '', scopeProjectIds: [], constraints: '', protectedPaths: [], tokenBudget: '',
  failLimit: String(DEFAULT_FAIL_LIMIT), stopWhen: '', limitSsh: false, sshHosts: [],
});

export const contractDraftOf = (g: TeamGoal): ContractDraft => ({
  scope: g.scope, scopeProjectIds: g.scope_project_ids, constraints: g.constraints, protectedPaths: g.protected_paths,
  tokenBudget: g.token_budget == null ? '' : String(g.token_budget), failLimit: g.fail_limit == null ? '' : String(g.fail_limit),
  stopWhen: g.stop_when, limitSsh: g.ssh_hosts != null, sshHosts: g.ssh_hosts ?? [],
});

const optPositiveInt = (s: string) => s.trim() === '' || (Number.isInteger(Number(s)) && Number(s) >= 1);

export const contractDraftValid = (d: ContractDraft) => optPositiveInt(d.tokenBudget) && optPositiveInt(d.failLimit);

/** 委托单字段的提交形状（空额度 / 空失败上限 = null = 不限 / 不判；没限定 SSH 主机 = null） */
export function contractFields(d: ContractDraft) {
  return {
    scope: d.scope.trim(),
    scope_project_ids: d.scopeProjectIds,
    constraints: d.constraints.trim(),
    protected_paths: d.protectedPaths,
    token_budget: d.tokenBudget.trim() === '' ? null : Number(d.tokenBudget),
    fail_limit: d.failLimit.trim() === '' ? null : Number(d.failLimit),
    stop_when: d.stopWhen.trim(),
    ssh_hosts: d.limitSsh ? d.sshHosts : null,
  };
}

/** 只留跟当前目标不一样的字段（没改就不发，免得白涨版本号） */
export function contractPatch(goal: TeamGoal, next: Record<string, unknown>): Record<string, unknown> {
  const cur = goal as unknown as Record<string, unknown>;
  return Object.fromEntries(Object.entries(next).filter(([k, v]) => JSON.stringify(cur[k]) !== JSON.stringify(v)));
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

/** 团队空间的目标列表；`goal:*` / `goal_update:*` / `goal_kr:*` 事件由实时同步失效。 */
export function useGoals(spaceId: string, params: Record<string, string> = {}): { goals: TeamGoal[]; loaded: boolean; error: string; refresh: () => void } {
  const query = useQuery(goalListOptions(spaceId, qs(params)), teamQueryClient);
  const { refetch } = query;
  const refresh = useCallback(() => void refetch(), [refetch]);
  return { goals: query.data ?? NO_GOALS, loaded: !query.isPending, error: query.error?.message ?? '', refresh };
}

const NO_GOALS: TeamGoal[] = [];
