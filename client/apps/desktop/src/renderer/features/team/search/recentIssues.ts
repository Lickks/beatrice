/**
 * 最近看过的任务（照 Multica recent-issues-store）：命令面板空查询时列出，也用来认出当前页的任务。
 * 每个团队空间一份，存在 localStorage，最多 20 条，最新的在前。存的是打开那一刻的快照。
 */
export interface RecentIssue {
  id: string;
  identifier: string;
  title: string;
  status_category?: string | null;
}

const MAX = 20;
const key = (spaceId: string) => `team.recentIssues.${spaceId}`;

export function recentIssues(spaceId: string): RecentIssue[] {
  try {
    const list = JSON.parse(localStorage.getItem(key(spaceId)) ?? '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function rememberIssue(spaceId: string, issue: RecentIssue): void {
  const { id, identifier, title, status_category } = issue;
  const next = [{ id, identifier, title, status_category }, ...recentIssues(spaceId).filter((i) => i.id !== id)];
  try {
    localStorage.setItem(key(spaceId), JSON.stringify(next.slice(0, MAX)));
  } catch {
    // 存不下就不记
  }
}
