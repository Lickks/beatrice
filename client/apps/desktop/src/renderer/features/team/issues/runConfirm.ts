/**
 * 「开始 / 暂不开始」确认窗（照 Multica assigning-issues）：
 * - 分配给数字员工 / 小队，且任务不在 backlog → 问
 * - 负责人已是数字员工 / 小队，把任务从 backlog 移到非 backlog、非终态 → 问
 * 选「暂不开始」= 这次写入带 suppress_run:true；取消 = 不写。
 */
import { useTranslation } from 'react-i18next';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';

import { teamApi } from '../api';
import { isAgentAssignee, useIssueCatalog } from './catalog';
import type { StatusCategory, TeamIssue } from './types';

export interface RunShape {
  status: string;
  assignee_type: string | null;
  assignee_id: string | null;
}

export function needsRunConfirm(
  prev: RunShape | null,
  next: RunShape,
  categoryOf: (key: string) => StatusCategory | undefined,
): boolean {
  if (!isAgentAssignee(next.assignee_type) || !next.assignee_id) return false;
  const assigneeChanged = !prev || prev.assignee_type !== next.assignee_type || prev.assignee_id !== next.assignee_id;
  if (assigneeChanged) return next.status !== 'backlog';
  if (prev.status !== 'backlog' || next.status === 'backlog') return false;
  const cat = categoryOf(next.status);
  return cat !== 'done' && cat !== 'closed';
}

export type RunChoice = 'start' | 'suppress' | null;

/** 返回一个弹窗函数；没有 ConfirmDialogProvider 时直接当「开始」。 */
export function useRunConfirm(): (agentName: string) => Promise<RunChoice> {
  const { t } = useTranslation('teamIssues');
  const dialog = useOptionalConfirmDialog();
  return async (agentName) => {
    if (!dialog) return 'start';
    const result = await dialog.confirmThree({
      title: t('runConfirm.title'),
      description: t('runConfirm.description', { name: agentName }),
      confirmText: t('runConfirm.start'),
      tertiaryText: t('runConfirm.suppress'),
      cancelText: t('action.cancel'),
      autoFocusConfirm: true,
    });
    return result === 'confirm' ? 'start' : result === 'tertiary' ? 'suppress' : null;
  };
}

/**
 * 改任务的统一入口：需要时先弹确认窗，再 PATCH（带 suppress_run）。
 * `handoff`：用户已在工作流交接确认窗里确认过（负责人由交接决定），不再弹这个确认窗，带上 stop_previous_assignee_runs。
 * 返回服务端的新任务；用户取消返回 null。错误照常抛出（TeamApiError）。
 */
export function useIssueWriter(): (
  issue: TeamIssue,
  patch: Record<string, unknown>,
  handoff?: { stopPreviousRuns: boolean },
) => Promise<TeamIssue | null> {
  const catalog = useIssueCatalog();
  const ask = useRunConfirm();
  return async (issue, patch, handoff) => {
    if (handoff) {
      return teamApi.patch<TeamIssue>(`/team/v1/issues/${issue.id}`, {
        ...patch,
        stop_previous_assignee_runs: handoff.stopPreviousRuns,
      });
    }
    const next: RunShape = {
      status: (patch.status as string) ?? issue.status,
      assignee_type: 'assignee_type' in patch ? (patch.assignee_type as string | null) : issue.assignee_type,
      assignee_id: 'assignee_id' in patch ? (patch.assignee_id as string | null) : issue.assignee_id,
    };
    let suppress = false;
    if (needsRunConfirm(issue, next, (k) => catalog.status(k)?.category)) {
      const choice = await ask(catalog.actorName(next.assignee_type, next.assignee_id));
      if (!choice) return null;
      suppress = choice === 'suppress';
    }
    return teamApi.patch<TeamIssue>(`/team/v1/issues/${issue.id}`, {
      ...patch,
      ...(suppress ? { suppress_run: true } : {}),
    });
  };
}
