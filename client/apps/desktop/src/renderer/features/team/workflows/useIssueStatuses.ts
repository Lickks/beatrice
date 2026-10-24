/**
 * 一个项目里的任务能用哪些状态、进入各状态交给谁（照 Multica 状态菜单 / 看板列跟随工作流）。
 *
 *   const { statuses, isAllowed, handlerLabel } = useIssueStatuses(spaceId, issue.project_id);
 *   statuses.map((s) => <Item key={s.key}>{s.name}{handlerLabel(s.key) && ` → ${handlerLabel(s.key)}`}</Item>)
 *
 * - `statuses`：看板列 / 状态菜单，按项目工作流的顺序（没项目或项目用 Default 时是 Default 的列）
 * - `isAllowed(key)`：命名工作流只收它列的状态；Default 什么都收（已在旧状态上的任务照旧）
 * - `handlerLabel(key)` / `handlerActor(key)`：进入该状态会交给谁；没项目、不交接或项目负责人没设时为空
 */
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { handsOff, projectWorkflow, stepHandlerActor, type TeamStatus, type WorkflowStep } from './model';
import { useWorkflowData } from './useWorkflowData';

export function useIssueStatuses(spaceId: string, projectId: string | null | undefined) {
  const { t } = useTranslation('teamWorkflows');
  const data = useWorkflowData(spaceId);
  const project = projectId ? data.projects.find((p) => p.id === projectId) ?? null : null;
  const workflow = projectWorkflow(data.workflows, project);

  const statuses = useMemo<TeamStatus[]>(() => {
    if (!workflow) return data.statuses;
    return workflow.steps.flatMap((s) => {
      const row = data.statusOf.get(s.status_key);
      return row ? [row] : [];
    });
  }, [workflow, data.statuses, data.statusOf]);

  const stepFor = useCallback(
    (key: string): WorkflowStep | undefined => workflow?.steps.find((s) => s.status_key === key),
    [workflow],
  );
  const isAllowed = useCallback(
    (key: string) => !workflow || workflow.is_default ? data.statusOf.has(key) : !!stepFor(key),
    [workflow, data.statusOf, stepFor],
  );
  const handlerActor = useCallback(
    (key: string) => (project ? stepHandlerActor(stepFor(key), project) : null),
    [project, stepFor],
  );
  const handlerLabel = useCallback(
    (key: string): string => {
      const step = stepFor(key);
      if (!project || !handsOff(step)) return '';
      const actor = stepHandlerActor(step, project);
      if (step!.handler.type === 'project_lead') {
        return actor ? t('handler.projectLeadNamed', { name: data.actorName(actor.type, actor.id) }) : '';
      }
      return actor ? data.actorName(actor.type, actor.id) : '';
    },
    [project, stepFor, data, t],
  );

  return {
    loaded: data.loaded,
    workflow,
    project,
    statuses,
    allStatuses: data.statuses,
    stepFor,
    isAllowed,
    handlerActor,
    handlerLabel,
  };
}
