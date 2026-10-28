import { useCallback, useEffect, useState } from 'react';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';

/**
 * 有数字员工在跑（运行中或排队中）的任务 id（照 Multica useIssueSurfaceActivity）。`enabled`（收件箱主视图；已归档里不用）时取，菜单项上的数量也靠它，
 * 收到 `run:*` / `reset` 时重取。
 */
export function useActiveIssueIds(spaceId: string, enabled: boolean): ReadonlySet<string> {
  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  const load = useCallback(() => {
    if (!spaceId || !enabled) return;
    teamApi
      .get<{ issue_id: string | null }[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/runs?status=active&limit=500`)
      .then((runs) => setIds(new Set((Array.isArray(runs) ? runs : []).flatMap((r) => (r.issue_id ? [r.issue_id] : [])))))
      .catch(() => undefined);
  }, [spaceId, enabled]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (enabled && (e.type === 'reset' || (e.type.startsWith('run:') && (!e.space_id || e.space_id === spaceId)))) load();
  });
  return ids;
}
