/**
 * 设置·工作流与各处工作流组件共用的数据：状态库、工作流、项目、数字员工、成员。
 * 收到本空间的 status / workflow / project / employee / member 事件或 `reset` 时重取。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import type { TeamProjectLite, TeamStatus, Workflow } from './model';

export interface EmployeeLite {
  id: string;
  name: string;
  archived_at?: string | null;
}

export interface MemberLite {
  user_id: string;
  username: string;
  display_name: string;
  kind?: string;
}

const RELEVANT = ['status:', 'workflow:', 'project:', 'employee:', 'member:'];

export function useWorkflowData(spaceId: string) {
  const [statuses, setStatuses] = useState<TeamStatus[]>([]);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [projects, setProjects] = useState<TeamProjectLite[]>([]);
  const [employees, setEmployees] = useState<EmployeeLite[]>([]);
  const [members, setMembers] = useState<MemberLite[]>([]);
  const [loaded, setLoaded] = useState(false);

  const reload = useCallback(() => {
    if (!spaceId) return;
    const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}`;
    const list = <T,>(p: Promise<T[]>) => p.then((v) => (Array.isArray(v) ? v : [])).catch(() => [] as T[]);
    void Promise.all([
      list(teamApi.get<TeamStatus[]>(`${base}/statuses`)),
      teamApi.get<{ workflows: Workflow[] }>(`${base}/workflows`).then((v) => v?.workflows ?? []).catch(() => []),
      list(teamApi.get<TeamProjectLite[]>(`${base}/projects`)),
      list(teamApi.get<EmployeeLite[]>(`${base}/employees`)),
      list(teamApi.get<MemberLite[]>(`${base}/members`)),
    ]).then(([s, w, p, e, m]) => {
      setStatuses(s);
      setWorkflows(w);
      setProjects(p);
      setEmployees(e);
      setMembers(m.filter((x) => x.kind !== 'ai'));
      setLoaded(true);
    });
  }, [spaceId]);

  useEffect(reload, [reload]);
  useTeamEvents((e) => {
    if (e.type === 'reset') reload();
    else if (e.space_id === spaceId && RELEVANT.some((p) => e.type.startsWith(p))) reload();
  });

  const statusOf = useMemo(() => new Map(statuses.map((s) => [s.key, s])), [statuses]);
  const actorName = useCallback(
    (type: string | null | undefined, id: string | null | undefined): string => {
      if (!type || !id) return '';
      if (type === 'employee') return employees.find((x) => x.id === id)?.name ?? '';
      if (type === 'member') {
        const m = members.find((x) => x.user_id === id);
        return m ? m.display_name || m.username : '';
      }
      return '';
    },
    [employees, members],
  );

  return { statuses, statusOf, workflows, projects, employees, members, loaded, reload, actorName };
}

export type WorkflowData = ReturnType<typeof useWorkflowData>;
