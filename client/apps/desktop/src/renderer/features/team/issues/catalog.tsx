/**
 * 团队空间的「字典」：状态库、标签、自定义属性、成员、数字员工、小队、项目，外加我派活给谁的次数。
 * 任务相关的选择器都从这里取；页面用 <IssueCatalogProvider spaceId> 包一层即可。
 * 数据来自共享缓存（`query/queries.ts`），对应实时事件或 reset 时由外壳上的实时同步失效。
 */
import { useQuery } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';

import { teamQueryClient } from '../query/client';
import {
  assigneeFrequencyOptions,
  employeeListOptions,
  issueStatusKeys,
  labelKeys,
  labelListOptions,
  memberListOptions,
  projectKeys,
  projectListOptions,
  propertyKeys,
  propertyListOptions,
  squadAllListOptions,
  squadListOptions,
  statusListOptions,
  workspaceKeys,
} from '../query/queries';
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

const CatalogContext = createContext<IssueCatalog | null>(null);

const NONE: never[] = [];
const FREQUENCY_NONE = new Map<string, number>();

/**
 * 字典由共享缓存里的几份 query 拼成（状态库、标签、属性、成员、员工、小队、项目、派活次数）：
 * 同一空间里多个页面 / 选择器同时用也只请求一次，切走再切回立刻有值。事件失效由外壳上的实时同步统一发。
 */
export function useLoadIssueCatalog(spaceId: string): IssueCatalog {
  const meId = useTeamMe()?.id;
  const statusesQ = useQuery(statusListOptions(spaceId), teamQueryClient);
  const labelsQ = useQuery(labelListOptions(spaceId), teamQueryClient);
  const propertiesQ = useQuery(propertyListOptions(spaceId), teamQueryClient);
  const membersQ = useQuery(memberListOptions(spaceId), teamQueryClient);
  const employeesQ = useQuery(employeeListOptions(spaceId), teamQueryClient);
  const squadsQ = useQuery(squadListOptions(spaceId), teamQueryClient);
  const allSquadsQ = useQuery(squadAllListOptions(spaceId), teamQueryClient);
  const projectsQ = useQuery(projectListOptions(spaceId), teamQueryClient);
  const frequencyQ = useQuery(assigneeFrequencyOptions(spaceId), teamQueryClient);

  // 小队 / 项目 / 派活次数接口没上线（报错）时当空，不挡住整个字典
  const loaded = !!spaceId && [statusesQ, labelsQ, propertiesQ, membersQ, employeesQ, squadsQ, projectsQ, frequencyQ].every((q) => !q.isPending);

  const refresh = useCallback(() => {
    if (!spaceId) return;
    for (const queryKey of [
      issueStatusKeys.list(spaceId),
      labelKeys.list(spaceId),
      propertyKeys.list(spaceId),
      workspaceKeys.members(spaceId),
      workspaceKeys.employees(spaceId),
      workspaceKeys.squads(spaceId),
      projectKeys.list(spaceId),
      workspaceKeys.assigneeFrequency(spaceId),
    ]) {
      void teamQueryClient.invalidateQueries({ queryKey });
    }
  }, [spaceId]);

  const statuses = statusesQ.data ?? NONE;
  const members = (membersQ.data ?? NONE) as TeamMember[];
  const allEmployees = employeesQ.data;
  const allSquads = squadsQ.data;
  const namedSquads = allSquadsQ.data;
  const frequencyRows = frequencyQ.data;
  const employees = useMemo(() => (allEmployees ?? NONE).filter((e) => !e.archived_at) as TeamEmployeeLite[], [allEmployees]);
  const squads = useMemo(() => (allSquads ?? NONE).filter((s) => !s.archived_at), [allSquads]);
  const frequency = useMemo(
    () => (frequencyRows ? new Map(frequencyRows.map((f) => [`${f.assignee_type}:${f.assignee_id}`, f.frequency])) : FREQUENCY_NONE),
    [frequencyRows],
  );

  return useMemo(() => {
    const statusMap = new Map(statuses.map((s) => [s.key, s]));
    const names = new Map<string, string>();
    for (const m of members) names.set(`member:${m.user_id}`, m.display_name || m.username);
    // 名字表用含已归档的全量：归档员工 / 小队负责的任务、旧提及仍要显示名字；选择器只给未归档的
    for (const e of allEmployees ?? NONE) names.set(`employee:${e.id}`, e.name);
    for (const s of namedSquads ?? allSquads ?? NONE) names.set(`squad:${s.id}`, s.name);
    return {
      spaceId,
      statuses,
      labels: labelsQ.data ?? NONE,
      properties: propertiesQ.data ?? NONE,
      members,
      employees,
      squads,
      projects: (projectsQ.data ?? NONE) as TeamProjectLite[],
      frequency,
      loaded,
      me: members.find((m) => m.user_id === meId),
      refresh,
      status: (key: string) => statusMap.get(key),
      actorName: (type, id) => (type && id ? (names.get(`${type}:${id}`) ?? '') : ''),
    };
  }, [spaceId, statuses, labelsQ.data, propertiesQ.data, members, employees, squads, allEmployees, allSquads, namedSquads, projectsQ.data, frequency, loaded, refresh, meId]);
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
