import { isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { isReviewSessionSource } from '../../shared/sessionSource';

/**
 * /review Reviewer tasks are omitted from the ordinary task list and never notify
 * on their own: the result is published to the source task, which is where the
 * user (and the source agent) continues.
 */
export async function isReviewSessionNotificationTarget(sessionId: string): Promise<boolean> {
  const row = await window.electronAPI.localDb.sessions.get(sessionId).catch(() => null);
  return (
    !!row
    && typeof row === 'object'
    && isReviewSessionSource((row as { source?: unknown }).source)
  );
}

/**
 * 从多份会话快照里找出通知要用的会话。
 *
 * 侧栏当前的状态桶(活跃/已归档/全部)在点开通知的那一刻,可能不包含刚完成
 * 的会话——例如切到「已归档」视图时,一个活跃任务完成了。逐个来源找下去
 * (例如无筛选的 `includeArchived: 'all'` 快照),通知标题才能取到真实标题,
 * 而不是「未命名任务」。
 */
export function findSessionNotificationSession<T extends { id: string; title?: unknown }>(
  sessionId: string,
  sources: readonly (readonly T[])[],
): T | null {
  let fallback: T | null = null;
  for (const source of sources) {
    const session = source.find((candidate) => candidate.id === sessionId);
    if (!session) continue;
    fallback ??= session;

    // A stale visible snapshot can still contain the session with its initial
    // placeholder title. Keep looking for a complete snapshot with a title
    // that can be shown in the notification.
    if (
      typeof session.title === 'string'
      && session.title.trim()
      && !isDefaultDraftSessionTitle(session.title)
    ) {
      return session;
    }
  }
  return fallback;
}
