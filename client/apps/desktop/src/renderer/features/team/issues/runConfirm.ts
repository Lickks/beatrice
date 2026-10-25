/**
 * 「开始 / 暂不开始」确认窗（照 Multica run-confirm）：
 * - 分配给数字员工 / 小队，且任务不在 backlog → 问「确认指派？」
 * - 负责人已是数字员工 / 小队，把任务从 backlog 移到非 backlog、非终态 → 问「现在开始处理？」
 * 正文点名交给谁（加粗）。只有两个按钮：「暂不开始」= 这次写入带 suppress_run:true；「开始」= 照常写；
 * 右上角 × / Esc = 什么都不写。
 */
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { X } from 'lucide-react';
import { createElement as h } from 'react';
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

/** assign = 这次写入换了负责人；promote = 负责人没变、把任务移出 backlog */
export type RunConfirmMode = 'assign' | 'promote';

/** 返回一个弹窗函数；没有 ConfirmDialogProvider 时直接当「开始」。 */
export function useRunConfirm(): (agentName: string, mode?: RunConfirmMode, count?: number) => Promise<RunChoice> {
  const { t } = useTranslation('teamIssues');
  const dialog = useOptionalConfirmDialog();
  return async (agentName, mode = 'assign', count = 1) => {
    if (!dialog) return 'start';
    const key = mode === 'promote' ? 'runConfirm.promote' : count > 1 ? 'runConfirm.assignBatch' : 'runConfirm.assign';
    // 名字两边的占位符拆开，名字单独加粗（各语言名字在句中的位置不同）
    const [before, after = ''] = t(key, { name: '\u0000', count }).split('\u0000');
    const content = h(
      'p',
      { className: 'text-base text-[var(--confirm-desc)]' },
      before,
      h('strong', { className: 'font-semibold text-[var(--confirm-title)]' }, agentName),
      after,
      // 共享确认窗没有右上角关闭：放一个 Cancel 原语（定位到弹窗右上角），点它和 Esc 一样什么都不写
      h(
        AlertDialog.Cancel,
        {
          'aria-label': t('action.close'),
          className:
            'absolute right-3 top-3 flex h-7 w-7 items-center justify-center rounded-full text-[var(--confirm-desc)] hover:bg-[var(--confirm-btn-secondary-hover)]',
        },
        h(X, { size: 16 }),
      ),
    );
    const result = await dialog.confirmThree({
      title: t(mode === 'promote' ? 'runConfirm.titlePromote' : 'runConfirm.titleAssign'),
      content,
      describeContent: true,
      confirmText: t('runConfirm.start'),
      tertiaryText: t('runConfirm.suppress'),
      showCancel: false,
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
      const assigneeChanged = next.assignee_type !== issue.assignee_type || next.assignee_id !== issue.assignee_id;
      const choice = await ask(catalog.actorName(next.assignee_type, next.assignee_id), assigneeChanged ? 'assign' : 'promote');
      if (!choice) return null;
      suppress = choice === 'suppress';
    }
    return teamApi.patch<TeamIssue>(`/team/v1/issues/${issue.id}`, {
      ...patch,
      ...(suppress ? { suppress_run: true } : {}),
    });
  };
}
