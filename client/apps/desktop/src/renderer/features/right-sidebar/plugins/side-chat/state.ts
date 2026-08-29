/** 侧边对话 tab 的持久化状态:只记住它挂着哪条会话。 */
export interface SideChatState {
  /** null = 还没建出来(首次挂载 / 上次建失败)。 */
  sessionId: string | null;
}

export function hydrateSideChatState(raw: unknown): SideChatState {
  if (!raw || typeof raw !== 'object') return { sessionId: null };
  const sessionId = (raw as { sessionId?: unknown }).sessionId;
  return { sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null };
}
