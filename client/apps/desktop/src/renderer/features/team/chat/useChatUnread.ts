/**
 * 侧栏「对话」的未读数（照 Multica countUnreadChatMessages）：我的进行中对话里未读的数字员工回复总数。
 * 正在看的那个对话不算（对话页自己会把它标已读，不扣的话数字会闪一下又没了）。
 * 服务端只给聚合（`GET /spaces/{id}/chats/unread-count`），收到 `chat:*` 事件隔一会儿重取，不拉整张对话列表。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';

interface ChatUnread {
  count: number;
  by_chat: Record<string, number>;
}

const EMPTY: ChatUnread = { count: 0, by_chat: {} };
/** 一轮回复会连着来好几条 chat 事件，合成一次重取 */
const REFETCH_DELAY_MS = 300;

export function useChatUnread(spaceId: string, viewingChatId: string | null): number {
  const [unread, setUnread] = useState(EMPTY);
  const timer = useRef<number | undefined>(undefined);
  const refresh = useCallback(() => {
    teamApi
      .get<ChatUnread>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/chats/unread-count`)
      .then((v) => setUnread(v && typeof v.count === 'number' ? { count: v.count, by_chat: v.by_chat ?? {} } : EMPTY))
      .catch(() => setUnread(EMPTY));
  }, [spaceId]);
  useEffect(() => {
    setUnread(EMPTY);
    refresh();
    return () => window.clearTimeout(timer.current);
  }, [refresh]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || e.type.startsWith('chat:')) {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(refresh, e.type === 'reset' ? 0 : REFETCH_DELAY_MS);
    }
  });
  return Math.max(0, unread.count - (viewingChatId ? (unread.by_chat[viewingChatId] ?? 0) : 0));
}
