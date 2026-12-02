// The Solo main layout mounts one quick-chat panel per renderer.
let visibleSessionId: string | null = null;
const listeners = new Set<(sessionId: string) => void>();

export function getVisibleSoloQuickChatSessionId(): string | null {
  return visibleSessionId;
}

export function subscribeVisibleSoloQuickChatSession(
  listener: (sessionId: string) => void,
): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setVisibleSoloQuickChatSessionId(sessionId: string | null): void {
  if (visibleSessionId === sessionId) return;
  visibleSessionId = sessionId;
  if (sessionId) for (const listener of listeners) listener(sessionId);
}
