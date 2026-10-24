/**
 * 收件箱的数据形状与纯函数（照 Multica core/inbox）：同一任务的多条通知合并成一行、筛选。
 */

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
  details: Record<string, string | number>;
  issue_identifier: string | null;
  issue_title: string | null;
  issue_status: string | null;
  issue_status_category: string | null;
  issue_priority: string | null;
}

export type InboxView = 'inbox' | 'archived';

export const groupKey = (item: InboxItem): string => item.issue_id ?? item.id;

const newestFirst = (a: InboxItem, b: InboxItem) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0);

/** 每个任务只留最新一条；最新一条没有 comment_id 时借组里最近的 comment_id（打开时能定位到评论）。 */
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
    merged.push(
      commentId && newest.details?.comment_id !== commentId
        ? { ...newest, details: { ...newest.details, comment_id: commentId } }
        : newest,
    );
  }
  return merged.sort(newestFirst);
}

export interface InboxFilters {
  unreadOnly: boolean;
  statuses: string[];
  priorities: string[];
  /** `actor_type:actor_id` */
  actors: string[];
}

export const EMPTY_FILTERS: InboxFilters = { unreadOnly: false, statuses: [], priorities: [], actors: [] };

export const actorKey = (item: InboxItem): string | null =>
  item.actor_id ? `${item.actor_type ?? 'member'}:${item.actor_id}` : null;

export function filterCount(f: InboxFilters): number {
  return (f.unreadOnly ? 1 : 0) + f.statuses.length + f.priorities.length + f.actors.length;
}

export function filterItems(items: InboxItem[], f: InboxFilters): InboxItem[] {
  return items.filter(
    (i) =>
      (!f.unreadOnly || !i.read) &&
      (f.statuses.length === 0 || (i.issue_status != null && f.statuses.includes(i.issue_status))) &&
      (f.priorities.length === 0 || (i.issue_priority != null && f.priorities.includes(i.issue_priority))) &&
      (f.actors.length === 0 || f.actors.includes(actorKey(i) ?? '')),
  );
}

export function toggle(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}
