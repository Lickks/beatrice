import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';

import { teamPath } from '../nav';

type ChatNavigation = {
  sessions: ReadonlyMap<string, string>;
  remember: (spaceId: string, chatId: string | null, onlyIf?: string) => void;
};

const ChatNavigationContext = createContext<ChatNavigation | null>(null);

/** Mounted inside the login boundary so switching pages keeps the selection and switching accounts resets it. */
export function TeamChatNavigationProvider({ children }: { children: ReactNode }) {
  const [sessions, setSessions] = useState<ReadonlyMap<string, string>>(() => new Map());
  const remember = useCallback((spaceId: string, chatId: string | null, onlyIf?: string) => {
    if (!spaceId) return;
    setSessions((previous) => {
      const current = previous.get(spaceId);
      if (current === (chatId ?? undefined) || (onlyIf !== undefined && current !== onlyIf)) return previous;
      const next = new Map(previous);
      if (chatId) next.set(spaceId, chatId);
      else next.delete(spaceId);
      return next;
    });
  }, []);
  const value = useMemo(() => ({ sessions, remember }), [sessions, remember]);
  return <ChatNavigationContext.Provider value={value}>{children}</ChatNavigationContext.Provider>;
}

export function useTeamChatNavigation() {
  return useContext(ChatNavigationContext);
}

export function useTeamChatDestination(spaceId: string) {
  const memory = useTeamChatNavigation();
  const { pathname } = useLocation();
  const base = teamPath(spaceId, 'chat');
  const saved = pathname === base ? undefined : memory?.sessions.get(spaceId);
  return useMemo(() => ({
    to: saved ? `${base}?session=${encodeURIComponent(saved)}` : base,
    state: saved ? { restoredChatId: saved } : undefined,
  }), [base, saved]);
}
