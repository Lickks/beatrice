/**
 * 时间线虚拟化后，小地图要跳的评论可能没挂在 DOM 里：Timeline 挂上时按任务登记一个「跳到这条评论」，
 * 小地图在 DOM 里找不到锚点时调它（照 Multica：按索引 scrollToIndex，让 Virtuoso 把那一段画出来）。
 */
const navs = new Map<string, (commentId: string) => void>();

export function registerTimelineNav(issueId: string, jump: (commentId: string) => void): () => void {
  navs.set(issueId, jump);
  return () => {
    if (navs.get(issueId) === jump) navs.delete(issueId);
  };
}

export const jumpToTimelineComment = (issueId: string, commentId: string) => navs.get(issueId)?.(commentId);
