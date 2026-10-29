/**
 * 设置·工作流与各处工作流组件共用的数据：状态库、工作流、项目、数字员工、成员。
 * 来自共享缓存（`query/queries.ts`），每个状态选择器都用它也只请求一次；事件失效由外壳上的实时同步统一发。
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { teamQueryClient } from '../query/client';
import {
  employeeListOptions,
  issueStatusKeys,
  issueWorkflowKeys,
  memberListOptions,
  projectKeys,
  projectListOptions,
  statusListOptions,
  workflowListOptions,
  workspaceKeys,
} from '../query/queries';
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

const NONE: never[] = [];

export function useWorkflowData(spaceId: string) {
  const statusesQ = useQuery(statusListOptions(spaceId), teamQueryClient);
  const workflowsQ = useQuery(workflowListOptions(spaceId), teamQueryClient);
  const projectsQ = useQuery(projectListOptions(spaceId), teamQueryClient);
  const employeesQ = useQuery(employeeListOptions(spaceId), teamQueryClient);
  const membersQ = useQuery(memberListOptions(spaceId), teamQueryClient);

  const statuses = (statusesQ.data ?? NONE) as TeamStatus[];
  const workflows = (workflowsQ.data ?? NONE) as Workflow[];
  const projects = (projectsQ.data ?? NONE) as TeamProjectLite[];
  const allEmployees = employeesQ.data;
  const allMembers = membersQ.data;
  const employees = useMemo(() => (allEmployees ?? NONE).filter((e) => !e.archived_at) as EmployeeLite[], [allEmployees]);
  const members = useMemo(() => (allMembers ?? NONE).filter((x) => x.kind !== 'ai') as MemberLite[], [allMembers]);
  const loaded = !!spaceId && [statusesQ, workflowsQ, projectsQ, employeesQ, membersQ].every((q) => !q.isPending);

  /** 工作流设置页改完后手动重取（实时事件会再失效一次，请求被合并） */
  const reload = useCallback(() => {
    if (!spaceId) return;
    for (const queryKey of [
      issueStatusKeys.list(spaceId),
      issueWorkflowKeys.list(spaceId),
      projectKeys.list(spaceId),
      workspaceKeys.employees(spaceId),
      workspaceKeys.members(spaceId),
    ]) {
      void teamQueryClient.invalidateQueries({ queryKey });
    }
  }, [spaceId]);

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
