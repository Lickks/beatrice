/**
 * 当前团队空间的详情 + 成员，设置·通用 / 成员共用。收到本空间的 `space:*` / `member:*` 或 `reset` 时重取。
 */
import { useCallback, useEffect, useState } from 'react';

import { useAuth } from '@/contexts/AuthContext';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';

export type SpaceRole = 'owner' | 'admin' | 'member';

export interface SpaceDetail {
  id: string;
  name: string;
  slug: string;
  description: string;
  context: string;
  icon: string;
  issue_prefix: string;
  settings: Record<string, unknown>;
  role: SpaceRole;
}

export interface SpaceMember {
  space_id: string;
  user_id: string;
  role: SpaceRole;
  username: string;
  display_name: string;
  kind: string;
  created_at: string;
}

export interface SpaceState {
  space: SpaceDetail | null;
  members: SpaceMember[];
  /** 当前用户在成员表里的用户名（产品模式身份 `awb:<用户名>`）；拿不到时为 null */
  myUsername: string | null;
  error: unknown;
  refresh: () => void;
}

export function useSpace(spaceId: string): SpaceState {
  const { user } = useAuth();
  const [space, setSpace] = useState<SpaceDetail | null>(null);
  const [members, setMembers] = useState<SpaceMember[]>([]);
  const [error, setError] = useState<unknown>(null);

  const refresh = useCallback(() => {
    const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}`;
    teamApi
      .get<SpaceDetail>(base)
      .then((value) => {
        setSpace(value);
        setError(null);
      })
      .catch(setError);
    teamApi
      .get<SpaceMember[]>(`${base}/members`)
      .then((list) => setMembers(Array.isArray(list) ? list : []))
      .catch(() => setMembers([]));
  }, [spaceId]);

  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    if (e.type === 'reset') refresh();
    else if ((e.type.startsWith('space:') || e.type.startsWith('member:')) && e.space_id === spaceId) refresh();
  });

  const id = user?.id ?? '';
  return { space, members, myUsername: id.startsWith('awb:') ? id.slice(4) : null, error, refresh };
}
