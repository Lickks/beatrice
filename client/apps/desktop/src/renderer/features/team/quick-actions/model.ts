/**
 * 快捷操作（第 16 项）的接口形状与共用数据。接口见 server/control-plane/awb_cp/team/quick_actions.py。
 */
import type { TFunction } from 'i18next';
import { useCallback, useEffect, useState } from 'react';

import { decodeTeamError, qs, teamApi } from '../api';
import { useTeamEvents } from '../events';
import type { TeamComment, TriggerOutcome } from '../issues/types';

export type QuickActionTargetType = '' | 'employee' | 'squad';
export type QuickActionVisibility = 'private' | 'public';

export interface QuickAction {
  id: string;
  space_id: string;
  name: string;
  description: string;
  target_type: QuickActionTargetType;
  target_id: string;
  prompt: string;
  visibility: QuickActionVisibility;
  status: 'active' | 'archived';
  use_count: number;
  last_used_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  target_name: string;
  target_avatar: string;
  target_public: boolean;
  target_missing: boolean;
}

export type QuickActionComment = TeamComment & { quick_action_id?: string | null };

export const MAX_NAME = 32;
export const MAX_DESCRIPTION = 200;
export const MAX_PROMPT = 4000;
/** 侧栏默认露出的条数，多的折叠成「还有 N 个」（Multica QUICK_ACTION_SIDEBAR_LIMIT） */
export const SIDEBAR_LIMIT = 5;

export const quickActionsPath = (spaceId: string) => `/team/v1/spaces/${encodeURIComponent(spaceId)}/quick-actions`;
export const quickActionPath = (id: string) => `/team/v1/quick-actions/${encodeURIComponent(id)}`;
export const runPath = (issueId: string, id: string, op: 'run' | 'render') =>
  `/team/v1/issues/${encodeURIComponent(issueId)}/quick-actions/${encodeURIComponent(id)}/${op}`;

/** 本空间的快捷操作（服务端已按 use_count 降序），收到 `quick_action:*` / `reset` 时重取。 */
export function useQuickActions(spaceId: string, includeArchived = false) {
  const [actions, setActions] = useState<QuickAction[]>([]);
  const [loaded, setLoaded] = useState(false);
  const refresh = useCallback(() => {
    if (!spaceId) return;
    teamApi
      .get<QuickAction[]>(`${quickActionsPath(spaceId)}${qs({ include_archived: includeArchived || undefined })}`)
      .then((rows) => setActions(Array.isArray(rows) ? rows : []))
      .catch(() => setActions([]))
      .finally(() => setLoaded(true));
  }, [spaceId, includeArchived]);
  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || (e.type.startsWith('quick_action:') && e.space_id === spaceId)) refresh();
  });
  return { actions, loaded, refresh };
}

/** 提示词里的 `{{…}}`：服务端会拒，表单先提示。 */
export function findTemplateToken(prompt: string): string | null {
  return /\{\{[^}]*\}\}/.exec(prompt)?.[0] ?? null;
}

export function quickActionErrorText(t: TFunction, error: unknown): string {
  const e = decodeTeamError(error);
  return t(`errors.${e.code}`, { defaultValue: e.message || t('errors.generic') });
}

/** 把第一个目标的触发结果翻成一句话（合并进当前运行 ≠ 新开始一次，照 Multica outcomeMessage）。 */
export function outcomeMessage(
  t: TFunction,
  outcome: TriggerOutcome | undefined,
  name: string,
): { message: string; kind: 'success' | 'info' | 'error' } {
  switch (outcome?.status) {
    case 'queued':
      return { message: t('run.queued', { name }), kind: 'success' };
    case 'coalesced':
      return { message: t('run.coalesced', { name }), kind: 'info' };
    case 'steered':
      return { message: t('run.steered', { name }), kind: 'info' };
    case 'deferred':
      return { message: t('run.deferred', { name }), kind: 'info' };
    case 'blocked':
      return { message: t('run.blocked', { name }), kind: 'error' };
    default:
      return { message: t('run.posted'), kind: 'info' };
  }
}
