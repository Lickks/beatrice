/**
 * 设置·工作流与各处工作流组件共用的数据：状态库、工作流、项目、数字员工、成员。
 * 来自共享缓存（`query/queries.ts`），每个状态选择器都用它也只请求一次；事件失效由外壳上的实时同步统一发。
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { useIssueCatalog } from '../issues/catalog';
import { teamQueryClient } from '../query/client';
import {
  issueStatusKeys,
  issueWorkflowKeys,
  projectKeys,
  projectListOptions,
  statusListOptions,
  workflowListOptions,
  workspaceKeys,
} from '../query/queries';
import type { TeamProjectLite, TeamStatus, Workflow } from './model';

const NONE: never[] = [];

export function useWorkflowData(spaceId: string) {
  const catalog = useIssueCatalog();
  const statusesQ = useQuery(statusListOptions(spaceId), teamQueryClient);
  const workflowsQ = useQuery(workflowListOptions(spaceId), teamQueryClient);
  const projectsQ = useQuery(projectListOptions(spaceId), teamQueryClient);

  const statuses = (statusesQ.data ?? NONE) as TeamStatus[];
  const workflows = (workflowsQ.data ?? NONE) as Workflow[];
  const projects = (projectsQ.data ?? NONE) as TeamProjectLite[];
  const members = useMemo(() => catalog.members.filter((m) => m.kind !== 'ai'), [catalog.members]);
  const loaded = !!spaceId && catalog.loaded && [statusesQ, workflowsQ, projectsQ].every((q) => !q.isPending);

  /** 工作流设置页改完后手动重取（实时事件会再失效一次，请求被合并） */
  const reload = useCallback(() => {
    if (!spaceId) return;
    for (const queryKey of [
      issueStatusKeys.list(spaceId),
      issueWorkflowKeys.list(spaceId),
      projectKeys.list(spaceId),
      workspaceKeys.employees(spaceId),
      workspaceKeys.members(spaceId),
      workspaceKeys.squads(spaceId),
    ]) {
      void teamQueryClient.invalidateQueries({ queryKey });
    }
  }, [spaceId]);

  const statusOf = useMemo(() => new Map(statuses.map((s) => [s.key, s])), [statuses]);
  return { statuses, statusOf, workflows, projects, members, loaded, reload,
    employees: catalog.employees, squads: catalog.squads, actorName: catalog.actorName };
}

export type WorkflowData = ReturnType<typeof useWorkflowData>;
