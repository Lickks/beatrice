/**
 * 收件箱的数据形状与纯函数（照 Multica core/inbox）：同一任务的多条通知合并成一行、筛选。
 */

import type { GoalStatus } from '../goals/model';

export interface InboxItem {
  id: string;
  space_id: string;
  recipient_id: string;
  type: string;
  severity: 'action_required' | 'attention' | 'info';
  issue_id: string | null;
  title: string;
  body: string;
  read: boolean;
  archived: boolean;
  created_at: string;
  actor_type: string | null;
  actor_id: string | null;
  actor_name: string;
  details: Record<string, string | number | string[]>;
  issue_identifier: string | null;
  issue_title: string | null;
  issue_status: string | null;
  issue_status_category: string | null;
  issue_priority: string | null;
  /** 目标通知（没有任务）：通知指向的目标；目标已删时为 null */
  goal_id?: string | null;
  goal_title?: string | null;
  goal_status?: GoalStatus | null;
  /** 合并时算出：这组里最近一次运行的结果是失败（见 groupByIssue） */
  failed?: boolean;
  /** 失败时的原始报错（运行失败后数字员工发的那条系统评论），用来归纳成一句人话 */
  failure_text?: string;
}

export type InboxView = 'inbox' | 'archived';

/** 目标带来的、要人当场处理的通知：各占一行，右侧嵌目标详情（即使 details 里也带着任务） */
export const GOAL_CONTRACT_TYPES = new Set([
  'goal_verifier_proposed',
  'goal_verified',
  'goal_paused',
  'goal_decision',
  'goal_digest',
  'goal_budget_warning',
  'goal_achieved',
  'merge_approval',
]);

export const goalIdOf = (item: InboxItem): string | null => {
  if (item.goal_id) return item.goal_id;
  const id = GOAL_CONTRACT_TYPES.has(item.type) ? item.details?.goal_id : null;
  return typeof id === 'string' && id ? id : null;
};

export const groupKey = (item: InboxItem): string => (GOAL_CONTRACT_TYPES.has(item.type) ? item.id : (item.issue_id ?? item.id));

const newestFirst = (a: InboxItem, b: InboxItem) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0);

const RUN_RESULT = new Set(['task_failed', 'task_completed', 'agent_completed']);

/**
 * 每个任务只留最新一条；最新一条没有 comment_id 时借组里最近的 comment_id（打开时能定位到评论）。
 * 组里最近一条运行结果是 `task_failed` 时标 `failed`：失败后数字员工会再发一条报错评论，它比失败通知新，
 * 只看最新一条就认不出这是失败。
 */
export function groupByIssue(items: InboxItem[]): InboxItem[] {
  const groups = new Map<string, InboxItem[]>();
  for (const item of items) {
    const list = groups.get(groupKey(item)) ?? [];
    list.push(item);
    groups.set(groupKey(item), list);
  }
  const merged: InboxItem[] = [];
  for (const list of groups.values()) {
    list.sort(newestFirst);
    const newest = list[0];
    const commentId = newest.details?.comment_id ?? list.find((i) => i.details?.comment_id)?.details.comment_id;
    let row = commentId && newest.details?.comment_id !== commentId
      ? { ...newest, details: { ...newest.details, comment_id: commentId } }
      : newest;
    const lastRun = list.find((i) => RUN_RESULT.has(i.type));
    if (lastRun?.type === 'task_failed') {
      const report = list.find((i) => i.type === 'new_comment' && i.actor_type === 'employee' && i.created_at >= lastRun.created_at);
      row = { ...row, failed: true, failure_text: report?.body || lastRun.body };
    }
    merged.push(row);
  }
  return merged.sort(newestFirst);
}

export interface InboxFilters {
  unreadOnly: boolean;
  /** 只看没有数字员工在跑（运行中或排队中）的任务的通知；已归档视图不看这一项 */
  idleOnly: boolean;
  statuses: string[];
  priorities: string[];
  /** `actor_type:actor_id` */
  actors: string[];
}

export const EMPTY_FILTERS: InboxFilters = { unreadOnly: false, idleOnly: false, statuses: [], priorities: [], actors: [] };

export const actorKey = (item: InboxItem): string | null =>
  item.actor_id ? `${item.actor_type ?? 'member'}:${item.actor_id}` : null;

export function filterCount(f: InboxFilters): number {
  return (f.unreadOnly ? 1 : 0) + (f.idleOnly ? 1 : 0) + f.statuses.length + f.priorities.length + f.actors.length;
}

/** 已归档在服务端筛选，没有「没人在跑」这一维：选择先留着，不生效 */
export const archiveFilters = (f: InboxFilters): InboxFilters => (f.idleOnly ? { ...f, idleOnly: false } : f);

/**
 * `activeIssueIds`：有数字员工在跑（运行中或排队中）的任务（照 Multica idleOnly）。没有任务的通知（目标）不算「没人在跑」。
 * `pinnedIdleKey`：正在看的那组，开着时不被这一项筛掉（在详情里回复会让数字员工跑起来，行不能从眼前消失）。
 */
export function filterItems(
  items: InboxItem[],
  f: InboxFilters,
  { activeIssueIds, pinnedIdleKey }: { activeIssueIds?: { has(id: string): boolean }; pinnedIdleKey?: string | null } = {},
): InboxItem[] {
  return items.filter(
    (i) =>
      (!f.unreadOnly || !i.read) &&
      (!f.idleOnly ||
        (i.issue_id != null && !activeIssueIds?.has(i.issue_id)) ||
        (pinnedIdleKey != null && groupKey(i) === pinnedIdleKey)) &&
      (f.statuses.length === 0 || (i.issue_status != null && f.statuses.includes(i.issue_status))) &&
      (f.priorities.length === 0 || (i.issue_priority != null && f.priorities.includes(i.issue_priority))) &&
      (f.actors.length === 0 || f.actors.includes(actorKey(i) ?? '')),
  );
}

export function toggle(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

export type FailureKind = 'window' | 'model_api' | 'rate_limit' | 'quota' | 'auth' | 'repo' | 'timeout' | 'generic';

/**
 * 把运行报错归成一类，列表里显示人话（原始报错在任务详情的动态里）。
 * Beatrice 5 小时额度用完单独一类（`window`）；供应商余额 / 额度不足常带着 403 回来，先认额度
 * （和执行节点 classify_error 的 provider_quota_limit 同一口径）。
 */
export function failureKind(text = ''): FailureKind {
  // Beatrice 自己的 5 小时额度用完（节点报错尾巴 `[quota.window_exhausted …]`），不是供应商余额不足
  if (/\[quota\.window_exhausted[\] ]/.test(text)) return 'window';
  if (/quota|\b402\b|account balance|insufficient balance|credit balance|余额|额度/i.test(text)) return 'quota';
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) return 'rate_limit';
  if (/cloning into|fatal: |repository .*not found|could not read from remote|git clone/i.test(text)) return 'repo';
  if (/\b40[13]\b|unauthori[sz]ed|forbidden|authentication|invalid.{0,10}(api.?key|token)/i.test(text)) return 'auth';
  if (/api error|\b5\d\d\b|overloaded|invalid character '<'/i.test(text)) return 'model_api';
  if (/timed? ?out|timeout|inactivity/i.test(text)) return 'timeout';
  return 'generic';
}

/** 角落角色的姿势（和 Solo 会话同一套）：运行失败 / 额度用完一类用「失败」，有结果的用「完成」，其余都是要你看一眼 / 处理的 */
const TOAST_ERROR_TYPES = new Set([
  'task_failed',
  'quick_create_failed',
  'quota_exhausted',
  'autopilot_paused',
  'autopilot_quota_exceeded',
  'agent_hop_limit',
]);
const TOAST_DONE_TYPES = new Set(['task_completed', 'agent_completed', 'children_done', 'quick_create_done', 'goal_achieved']);

export function inboxToastKind(type: string): 'done' | 'error' | 'needs-reply' {
  if (TOAST_ERROR_TYPES.has(type)) return 'error';
  if (TOAST_DONE_TYPES.has(type)) return 'done';
  return 'needs-reply';
}
