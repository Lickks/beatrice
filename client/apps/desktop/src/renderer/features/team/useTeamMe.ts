/**
 * 当前登录用户在控制面的身份（`GET /team/v1/me`）。整个渲染进程共用一份，换了登录账号就重取；拿不到时为 null。
 *
 *   const me = useTeamMe();
 *   const isSelf = member.user_id === me?.id;
 */
import { useEffect, useState } from 'react';

import { useAuth } from '@/contexts/AuthContext';

import { teamApi } from './api';

export interface TeamMe {
  id: string;
  username: string;
  display_name: string;
}

let cache: { key: string; promise: Promise<TeamMe | null> } | null = null;

function loadMe(key: string): Promise<TeamMe | null> {
  if (cache?.key !== key) {
    const promise = teamApi
      .get<TeamMe>('/team/v1/me')
      .catch(() => null)
      .then((me) => {
        if (!me?.id && cache?.promise === promise) cache = null; // 失败不缓存，下次再取
        return me?.id ? me : null;
      });
    cache = { key, promise };
  }
  return cache.promise;
}

export function useTeamMe(): TeamMe | null {
  const key = useAuth().user?.id ?? '';
  const [me, setMe] = useState<TeamMe | null>(null);
  useEffect(() => {
    let alive = true;
    void loadMe(key).then((value) => alive && setMe(value));
    return () => {
      alive = false;
    };
  }, [key]);
  return me;
}
