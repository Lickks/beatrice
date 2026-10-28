import { useCallback, useEffect, useState } from 'react';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';

/** 任务上数字员工的状态：有在运行的是 `running`，只有排队 / 已派发还没跑的是 `queued` */
export type IssueActivity = 'running' | 'queued';

/**
 * 有数字员工在跑（运行中或排队中）的任务 id → 状态（照 Multica useIssueSurfaceActivity）。`enabled`（收件箱主视图；已归档里不用）时取，菜单项上的数量也靠它，
 * 收到 `run:*`（运行消息 `run:message` 不改状态，不重取）/ `reset` 时重取。
 */
export function useActiveIssueIds(spaceId: string, enabled: boolean): ReadonlyMap<string, IssueActivity> {
  const [ids, setIds] = useState<ReadonlyMap<string, IssueActivity>>(new Map());
  const load = useCallback(() => {
    if (!spaceId || !enabled) return;
    teamApi
      .get<{ issue_id: string | null; status: string }[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/runs?status=active&limit=500`)
      .then((runs) => {
        const next = new Map<string, IssueActivity>();
        for (const r of Array.isArray(runs) ? runs : []) {
          if (r.issue_id && next.get(r.issue_id) !== 'running') next.set(r.issue_id, r.status === 'running' ? 'running' : 'queued');
        }
        setIds(next);
      })
      .catch(() => undefined);
  }, [spaceId, enabled]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (enabled && (e.type === 'reset' || (e.type.startsWith('run:') && e.type !== 'run:message' && (!e.space_id || e.space_id === spaceId)))) load();
  });
  return ids;
}
