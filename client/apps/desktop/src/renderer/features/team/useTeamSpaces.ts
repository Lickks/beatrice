/**
 * 我加入的团队空间 + 各空间待处理数量。调用失败当空（只剩 Solo 和「新建团队空间」）。
 * 收到 `space:*` / `member:*` / `inbox:*` / `reset` 时重取。
 */
import { useCallback, useEffect, useState } from 'react';

import { teamApi } from './api';
import { useTeamEvents } from './events';

export interface TeamSpace {
  id: string;
  name: string;
  slug: string;
  icon?: string | null;
  role: 'owner' | 'admin' | 'member';
}

export interface TeamSpacesState {
  spaces: TeamSpace[];
  /** spaceId → 待处理数量 */
  unread: Record<string, number>;
  /** 空间列表至少成功取到过一次（失败时为 false，不据此判断「我已不在某空间」） */
  loaded: boolean;
  refresh: () => void;
}

const REFRESH_PREFIXES = ['space:', 'member:', 'inbox:'];

export function useTeamSpaces(): TeamSpacesState {
  const [spaces, setSpaces] = useState<TeamSpace[]>([]);
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(() => {
    teamApi
      .get<TeamSpace[]>('/team/v1/spaces')
      .then((list) => {
        setSpaces(Array.isArray(list) ? list : []);
        setLoaded(true);
      })
      .catch(() => setSpaces([]));
    teamApi
      .get<Record<string, number>>('/team/v1/inbox/unread-summary')
      .then((summary) => setUnread(summary && typeof summary === 'object' ? summary : {}))
      .catch(() => setUnread({}));
  }, []);

  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || REFRESH_PREFIXES.some((p) => e.type.startsWith(p))) refresh();
  });

  return { spaces, unread, loaded, refresh };
}
