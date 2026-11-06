/**
 * 目标（第 32 项，ADR-0032）：接口形状、状态外观、纯函数（分组、判据进度、指标走势、按钮可见性、账本树、任务树）、列表钩子。
 * 接口见 server/control-plane/awb_cp/team/goals.py。
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';

import { qs } from '../api';
import type { ActorType, StatusCategory } from '../issues/types';
import { teamQueryClient } from '../query/client';
import { goalListOptions } from '../query/pageQueries';

export const GOAL_STATUSES = ['drafting', 'running', 'verified', 'achieved', 'cancelled'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];
export type Comparator = 'gte' | 'lte' | 'eq';
export const COMPARATORS: Comparator[] = ['gte', 'lte', 'eq'];
export const COMPARATOR_SIGN: Record<Comparator, string> = { gte: '≥', lte: '≤', eq: '=' };

/**
 * 目标状态借任务状态圈和同语义的颜色（全界面一个状态一个颜色）：起草判据 = 待办灰空圈，推进中 = 进行中橙半圈，
 * 待验收 = 待检查绿 3/4 圈，已达成 = 已完成蓝勾，已取消 = 灰叉。
 */
export const GOAL_STATUS_LOOK: Record<GoalStatus, { category: StatusCategory; key: string; color: string }> = {
  drafting: { category: 'unstarted', key: 'todo', color: '#6b7280' },
  running: { category: 'started', key: 'in_progress', color: '#f59e0b' },
  verified: { category: 'started', key: 'in_review', color: '#22c55e' },
  achieved: { category: 'done', key: 'done', color: '#3b82f6' },
  cancelled: { category: 'closed', key: 'cancelled', color: '#6b7280' },
};

export type PauseReason = 'budget' | 'deadline' | 'protected_paths' | 'question' | 'escalated';

/** 暂停时服务端附的现场；字段按 pause_reason 分，其余为空 */
export interface PauseDetail {
  used?: number;
  budget?: number;
  due_date?: string;
  files?: string[];
  issue_id?: string;
  issue_identifier?: string;
  run_id?: string;
  question?: string;
  asked_by_run?: string;
  employee_id?: string;
  /** escalated：决策包 */
  summary?: string;
  tried?: string;
  options?: string[];
  recommendation?: string;
  partial?: string;
}

export type CheckState = 'pending' | 'running' | 'passed' | 'failed' | 'error';

/** 判据的指标：从输出里正则捕获一个数，和目标值比。 */
export interface GoalMetric {
  pattern: string;
  comparator: Comparator;
  target: number;
  unit: string;
}

/** 一条命令检查的一次结果（详情里的 history）。 */
export interface GoalCheckResult {
  id: string;
  check_id: string;
  iteration_id: string | null;
  merge_request_id: string | null;
  purpose: string;
  state: CheckState;
  exit_code: number | null;
  metric_value: number | null;
  ref: string;
  output: string;
  created_at: string;
}

export interface GoalCheck {
  id: string;
  goal_id: string;
  kind: 'command' | 'manual';
  name: string;
  command: string;
  project_id: string | null;
  project_name: string;
  timeout_seconds: number;
  metric: GoalMetric | null;
  protects: string[];
  state: CheckState;
  exit_code: number | null;
  output: string;
  ref: string;
  metric_value: number | null;
  best_metric: number | null;
  checked_at: string | null;
  confirmed_by: string | null;
  confirmed_by_name: string;
  confirmed_at: string | null;
  position: number;
  created_at: string;
  updated_at: string;
  /** 详情接口才带：最近的结果（时间正序） */
  history?: GoalCheckResult[];
}

export type MergeRequestState = 'pending' | 'verifying' | 'merging' | 'merged' | 'rejected' | 'failed' | 'open';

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

export type MergePolicy = 'gate' | 'approve';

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
  /** 换路阶梯每级几轮：连续这么多轮无进展就升一级 */
  stall_threshold: number;
  auto_achieve: boolean;
  consultant_id: string | null;
  consultant_name: string;
  verifier_confirmed_at: string | null;
  verified_at: string | null;
  ladder_level: number;
  no_progress: number;
  idle_level: number;
  next_iteration_at: string | null;
  pending_reasons: string[];
  iteration_count: number;
  scope: string;
  scope_project_ids: string[];
  scope_projects: { id: string; name: string }[];
  constraints: string;
  protected_paths: string[];
  token_budget: number | null;
  merge_policy: MergePolicy;
  /** null = 不限 */
  ssh_hosts: string[] | null;
  paused: boolean;
  paused_at: string | null;
  pause_reason: PauseReason | null;
  pause_detail: PauseDetail | null;
  contract_version: number;
  checks_running: boolean;
  issue_count: number;
  /** 命令检查通过数 / 人工检查通过数，各自带总数 */
  verifier: { passed: number; total: number; manual_passed: number; manual_total: number };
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
  goal_id: string;
  kind: 'comment' | 'system';
  author_type: ActorType;
  author_id: string;
  author_name: string;
  run_id: string | null;
  content: string;
  event: string;
  created_at: string;
}

export type LedgerEntryKind = 'milestone' | 'attempt' | 'fact' | 'decision' | 'consult';

export interface LedgerEntry {
  id: string;
  goal_id: string;
  kind: LedgerEntryKind;
  title: string;
  detail: string;
  status: string;
  parent_id: string | null;
  position: number;
  options: string[];
  default: string;
  answer: string;
  answered_by: string | null;
  answered_by_name: string;
  answered_at: string | null;
  iteration_id: string | null;
  author_type: ActorType;
  author_id: string;
  author_name: string;
  created_at: string;
  updated_at: string;
}

export interface GoalLedger {
  milestones: LedgerEntry[];
  attempts: LedgerEntry[];
  facts: LedgerEntry[];
  decisions: LedgerEntry[];
  consults: LedgerEntry[];
}

export type IterationRole = 'work' | 'draft' | 'consult' | 'escalate';
export type IterationPhase = 'running' | 'work' | 'verifying' | 'done' | 'abandoned';

export interface GoalIteration {
  id: string;
  seq: number;
  role: IterationRole;
  run_id: string | null;
  reasons: string[];
  phase: IterationPhase;
  passed: number | null;
  total: number | null;
  progress: boolean | null;
  regressed: string[];
  ladder_level: number;
  ledger_missing: boolean;
  tokens: number;
  started_at: string;
  finished_at: string | null;
}

/** 详情里的「现在在干什么 / 等什么」，形状照 goal_engine.wait_state()。 */
export type GoalWait =
  | { kind: 'paused'; reason: PauseReason }
  | { kind: 'accept' }
  | { kind: 'confirm' }
  | { kind: 'starting' }
  | { kind: 'backoff'; until: string; idle_level: number }
  | { kind: 'iterating'; iteration: number; role: IterationRole; run_id: string | null; run_status: string | null }
  | { kind: 'quota'; iteration: number; role: IterationRole; until: string }
  | { kind: 'work'; iteration: number; role: IterationRole; runs: number }
  | { kind: 'verifying'; iteration: number; role: IterationRole };

export interface GoalUsage {
  cost_usd?: number;
  run_count?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  total_seconds?: number;
  duration_count?: number;
  failed_count?: number;
  cancelled_count?: number;
  issue_count?: number;
  unpriced_models?: string[];
  total_tokens?: number;
  burn_per_day?: number;
  budget?: { goal_id: string; limit: number; used: number } | null;
  projected_exhaust_at?: string | null;
}

export interface GoalDetail extends TeamGoal {
  issues: GoalIssue[];
  sub_goals: TeamGoal[];
  updates: GoalUpdate[];
  usage: GoalUsage | null;
  checks: GoalCheck[];
  iterations: GoalIteration[];
  ledger: GoalLedger;
  wait: GoalWait | null;
  merge_requests: GoalMergeRequest[];
}

export const usageTokens = (usage: GoalUsage | null | undefined): number =>
  usage ? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.cache_read_tokens ?? 0) + (usage.cache_creation_tokens ?? 0) : 0;

/** 按状态分组（起草判据 → 推进中 → 待验收 → 已达成 → 已取消），空组不出；组内暂停的排前面，其余按更新时间倒序。 */
export function groupGoals(goals: TeamGoal[]): { status: GoalStatus; goals: TeamGoal[] }[] {
  return GOAL_STATUSES.map((status) => ({
    status,
    goals: goals
      .filter((g) => g.status === status)
      .sort((a, b) => Number(b.paused) - Number(a.paused) || (b.updated_at ?? '').localeCompare(a.updated_at ?? '')),
  })).filter((g) => g.goals.length > 0);
}

/** 判据通过数：命令检查通过 + 人工检查通过 / 两者总数。 */
export function verifierProgress(goal: Pick<TeamGoal, 'verifier'>): { met: number; total: number } {
  return {
    met: goal.verifier.passed + goal.verifier.manual_passed,
    total: goal.verifier.total + goal.verifier.manual_total,
  };
}

/** 指标走势：默认分支上读到的指标值（时间正序）；合并门在 MR 分支上跑的、没读到数的跳过。 */
export function metricSeries(check: Pick<GoalCheck, 'history'>): number[] {
  return (check.history ?? [])
    .filter((r) => r.purpose !== 'merge')
    .map((r) => r.metric_value)
    .filter((v): v is number => v !== null);
}

/** 服务端「委托单已修改」那条时间线的内容是 `v<版本>: <字段>, <字段>`（goals.py ``contract_changed``）。 */
export function parseContractUpdate(content: string): { version: number; fields: string[] } | null {
  const m = /^v(\d+): (.+)$/.exec(content.trim());
  return m ? { version: Number(m[1]), fields: m[2].split(',').map((f) => f.trim()).filter(Boolean) } : null;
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
  confirmVerifier: boolean;
  achieve: boolean;
  reopen: boolean;
  cancel: boolean;
  /** 改委托单、增删改检查、批 / 驳合并请求 */
  manage: boolean;
  /** 立即复核（目标已开工才有意义） */
  runChecks: boolean;
  resume: boolean;
  /** 回答账本里的待定决策 */
  answer: boolean;
}

/**
 * 详情页头的操作按钮（和服务端权限同口径）：确认判据只给提出人；达成 / 退回 / 取消 / 继续 / 改委托单给提出人和团队空间
 * owner / admin；回答决策给任何团队空间成员。达成、取消之后什么都没有。
 */
export function goalActions(
  goal: Pick<TeamGoal, 'status' | 'proposer_id' | 'paused'>,
  meId: string | undefined,
  role: string | undefined,
): GoalActions {
  const proposer = !!meId && meId === goal.proposer_id;
  const manager = proposer || role === 'owner' || role === 'admin';
  const open = goal.status !== 'achieved' && goal.status !== 'cancelled';
  return {
    confirmVerifier: proposer && goal.status === 'drafting',
    achieve: manager && (goal.status === 'verified' || goal.status === 'running'),
    reopen: manager && goal.status === 'verified',
    cancel: manager && open,
    manage: manager && open,
    runChecks: manager && (goal.status === 'running' || goal.status === 'verified'),
    resume: manager && open && goal.paused,
    answer: !!meId && open,
  };
}

export interface CheckDraft {
  kind: 'command' | 'manual';
  name: string;
  command: string;
  projectId: string;
  /** 秒；空 = 用服务端默认 */
  timeout: string;
  metricPattern: string;
  metricComparator: Comparator;
  metricTarget: string;
  metricUnit: string;
  protects: string[];
}

export const emptyCheck = (kind: CheckDraft['kind'] = 'command'): CheckDraft => ({
  kind, name: '', command: '', projectId: '', timeout: '',
  metricPattern: '', metricComparator: 'gte', metricTarget: '', metricUnit: '', protects: [],
});

const blankCheck = (c: CheckDraft) =>
  !c.name.trim() && !c.command.trim() && !c.projectId && !c.timeout.trim() &&
  !c.metricPattern.trim() && !c.metricTarget.trim() && !c.metricUnit.trim() && c.protects.length === 0;
const toNum = (s: string) => (s.trim() === '' ? NaN : Number(s));

export function checkDraftValid(c: CheckDraft): boolean {
  if (!c.name.trim()) return false;
  const t = c.timeout.trim();
  if (t !== '' && !(Number.isInteger(Number(t)) && Number(t) >= 1 && Number(t) <= 3600)) return false;
  if (c.metricPattern.trim() !== '' && !Number.isFinite(toNum(c.metricTarget))) return false;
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
    ...(c.kind === 'command' && c.metricPattern.trim() !== ''
      ? {
          metric: {
            pattern: c.metricPattern.trim(),
            comparator: c.metricComparator,
            target: Number(c.metricTarget),
            unit: c.metricUnit.trim(),
          },
        }
      : {}),
    ...(c.protects.length ? { protects: c.protects } : {}),
  };
}

/**
 * 新建时判据的前端门禁：写了一半的行不放行。空行不算；一条检查都不写也放行（目标从「起草判据」开始）。
 */
export function verifierIssue(checks: CheckDraft[]): 'invalid' | null {
  const filled = checks.filter((c) => !blankCheck(c));
  return filled.every(checkDraftValid) ? null : 'invalid';
}

export const filledChecks = (checks: CheckDraft[]) => checks.filter((c) => !blankCheck(c));

export interface ContractDraft {
  scope: string;
  scopeProjectIds: string[];
  constraints: string;
  protectedPaths: string[];
  tokenBudget: string;
  mergePolicy: MergePolicy;
  autoAchieve: boolean;
  limitSsh: boolean;
  sshHosts: string[];
}

export const emptyContractDraft = (): ContractDraft => ({
  scope: '', scopeProjectIds: [], constraints: '', protectedPaths: [], tokenBudget: '',
  mergePolicy: 'gate', autoAchieve: false, limitSsh: false, sshHosts: [],
});

export const contractDraftOf = (g: TeamGoal): ContractDraft => ({
  scope: g.scope, scopeProjectIds: g.scope_project_ids, constraints: g.constraints, protectedPaths: g.protected_paths,
  tokenBudget: g.token_budget == null ? '' : String(g.token_budget), mergePolicy: g.merge_policy,
  autoAchieve: g.auto_achieve, limitSsh: g.ssh_hosts != null, sshHosts: g.ssh_hosts ?? [],
});

const positiveInt = (s: string) => Number.isInteger(Number(s)) && Number(s) >= 1;
const optPositiveInt = (s: string) => s.trim() === '' || positiveInt(s);

export const contractDraftValid = (d: ContractDraft, { requireBudget }: { requireBudget: boolean }) =>
  requireBudget ? positiveInt(d.tokenBudget) : optPositiveInt(d.tokenBudget);

/** 委托单字段的提交形状（空额度 = null；没限定 SSH 主机 = null） */
export function contractFields(d: ContractDraft) {
  return {
    scope: d.scope.trim(),
    scope_project_ids: d.scopeProjectIds,
    constraints: d.constraints.trim(),
    protected_paths: d.protectedPaths,
    token_budget: d.tokenBudget.trim() === '' ? null : Number(d.tokenBudget),
    merge_policy: d.mergePolicy,
    auto_achieve: d.autoAchieve,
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

export interface MilestoneNode {
  entry: LedgerEntry;
  children: MilestoneNode[];
}

/** 里程碑树：父里程碑不在这一组里的当根；顺序照接口给的。 */
export function milestoneTree(entries: LedgerEntry[]): MilestoneNode[] {
  const ids = new Set(entries.map((e) => e.id));
  const nodes = new Map(entries.map((e) => [e.id, { entry: e, children: [] as MilestoneNode[] }]));
  const roots: MilestoneNode[] = [];
  for (const entry of entries) {
    const node = nodes.get(entry.id)!;
    if (entry.parent_id && ids.has(entry.parent_id) && entry.parent_id !== entry.id) nodes.get(entry.parent_id)!.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/** 「12.5 %」：值 + 单位（单位是 % 时不加空格）。 */
export function fmtValue(value: number, unit: string): string {
  const n = Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  if (!unit) return n;
  return unit === '%' ? `${n}%` : `${n} ${unit}`;
}

/** 团队空间的目标列表；`goal:*` / `goal_update:*` / `goal_ledger:*` / `goal_iteration:*` 事件由实时同步失效。 */
export function useGoals(spaceId: string, params: Record<string, string> = {}): { goals: TeamGoal[]; loaded: boolean; error: string; refresh: () => void } {
  const query = useQuery(goalListOptions(spaceId, qs(params)), teamQueryClient);
  const { refetch } = query;
  const refresh = useCallback(() => void refetch(), [refetch]);
  return { goals: query.data ?? NO_GOALS, loaded: !query.isPending, error: query.error?.message ?? '', refresh };
}

const NO_GOALS: TeamGoal[] = [];
