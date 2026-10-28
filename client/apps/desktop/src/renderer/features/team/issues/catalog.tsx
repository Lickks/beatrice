/**
 * 团队空间的「字典」：状态库、标签、自定义属性、成员、数字员工、小队、项目，外加我派活给谁的次数。
 * 任务相关的选择器都从这里取；页面用 <IssueCatalogProvider spaceId> 包一层即可。
 * 收到对应实时事件或 reset 时重取。小队 / 项目接口没上线（404）时当空。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import { useTeamMe } from '../useTeamMe';
import type {
  ActorType,
  TeamEmployeeLite,
  TeamLabel,
  TeamMember,
  TeamProjectLite,
  TeamProperty,
  TeamSquadLite,
  TeamStatus,
} from './types';

export interface IssueCatalog {
  spaceId: string;
  statuses: TeamStatus[];
  labels: TeamLabel[];
  properties: TeamProperty[];
  members: TeamMember[];
  employees: TeamEmployeeLite[];
  squads: TeamSquadLite[];
  projects: TeamProjectLite[];
  /** 我把任务派给谁的次数（`<类型>:<id>` → 次数，照 Multica assignee-frequency），负责人选择器按它排序 */
  frequency: Map<string, number>;
  loaded: boolean;
  /** 我在这个团队空间里的成员行（按 `GET /team/v1/me` 的 id 对上） */
  me: TeamMember | undefined;
  refresh: () => void;
  status: (key: string) => TeamStatus | undefined;
  actorName: (type: string | null | undefined, id: string | null | undefined) => string;
}

const EMPTY: Omit<IssueCatalog, 'refresh' | 'status' | 'actorName' | 'me'> = {
  spaceId: '',
  statuses: [],
  labels: [],
  properties: [],
  members: [],
  employees: [],
  squads: [],
  projects: [],
  frequency: new Map(),
  loaded: false,
};

const REFRESH_PREFIXES = ['status:', 'label:', 'property:', 'member:', 'employee:', 'squad:', 'project:', 'workflow:'];

const CatalogContext = createContext<IssueCatalog | null>(null);

async function list<T>(path: string): Promise<T[]> {
  try {
    const value = await teamApi.get<T[]>(path);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export function useLoadIssueCatalog(spaceId: string): IssueCatalog {
  const [data, setData] = useState(EMPTY);
  const meId = useTeamMe()?.id;

  const refresh = useCallback(() => {
    if (!spaceId) return;
    const base = `/team/v1/spaces/${spaceId}`;
    void Promise.all([
      list<TeamStatus>(`${base}/statuses`),
      list<TeamLabel>(`${base}/labels`),
      list<TeamProperty>(`${base}/properties`),
      list<TeamMember>(`${base}/members`),
      list<TeamEmployeeLite>(`${base}/employees`),
      list<TeamSquadLite>(`${base}/squads`),
      list<TeamProjectLite>(`${base}/projects`),
      list<{ assignee_type: string; assignee_id: string; frequency: number }>(`${base}/assignee-frequency`),
    ]).then(([statuses, labels, properties, members, employees, squads, projects, frequency]) =>
      setData({
        spaceId,
        statuses,
        labels,
        properties,
        members,
        employees,
        squads: squads.filter((s) => !s.archived_at),
        projects,
        frequency: new Map(frequency.map((f) => [`${f.assignee_type}:${f.assignee_id}`, f.frequency])),
        loaded: true,
      }),
    );
  }, [spaceId]);

  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || REFRESH_PREFIXES.some((p) => e.type.startsWith(p))) refresh();
  });

  return useMemo(() => {
    const statusMap = new Map(data.statuses.map((s) => [s.key, s]));
    const names = new Map<string, string>();
    for (const m of data.members) names.set(`member:${m.user_id}`, m.display_name || m.username);
    for (const e of data.employees) names.set(`employee:${e.id}`, e.name);
    for (const s of data.squads) names.set(`squad:${s.id}`, s.name);
    return {
      ...data,
      me: data.members.find((m) => m.user_id === meId),
      refresh,
      status: (key: string) => statusMap.get(key),
      actorName: (type, id) => (type && id ? (names.get(`${type}:${id}`) ?? '') : ''),
    };
  }, [data, refresh, meId]);
}

export function IssueCatalogProvider({ spaceId, children }: { spaceId: string; children: ReactNode }) {
  const catalog = useLoadIssueCatalog(spaceId);
  return <CatalogContext.Provider value={catalog}>{children}</CatalogContext.Provider>;
}

/** 取当前页面的字典；没有 Provider 时返回空字典（选择器显示为空，不崩）。 */
export function useIssueCatalog(): IssueCatalog {
  return (
    useContext(CatalogContext) ?? {
      ...EMPTY,
      me: undefined,
      refresh: () => {},
      status: () => undefined,
      actorName: () => '',
    }
  );
}

export function isAgentAssignee(type: ActorType | string | null | undefined): boolean {
  return type === 'employee' || type === 'squad';
}
