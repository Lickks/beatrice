import { teamApi } from '../api';
import type { GoalCheck, GoalMetric } from './model';

const goalUrl = (id: string) => `/team/v1/goals/${encodeURIComponent(id)}`;
const checkUrl = (id: string) => `/team/v1/goal-checks/${encodeURIComponent(id)}`;
const mrUrl = (id: string) => `/team/v1/merge-requests/${encodeURIComponent(id)}`;
const ledgerUrl = (id: string) => `/team/v1/goal-ledger/${encodeURIComponent(id)}`;

export interface CheckInput {
  kind: 'command' | 'manual';
  name: string;
  command?: string;
  project_id?: string;
  timeout_seconds?: number;
  /** null = 不读指标（编辑时用来清掉） */
  metric?: GoalMetric | null;
  protects?: string[];
}

export const goalApi = {
  patch: (id: string, body: Record<string, unknown>) => teamApi.patch(goalUrl(id), body),
  confirmVerifier: (id: string) => teamApi.post(`${goalUrl(id)}/confirm-verifier`),
  answer: (entryId: string, answer: string) => teamApi.post(`${ledgerUrl(entryId)}/answer`, { answer }),
  resume: (id: string, content?: string) => teamApi.post(`${goalUrl(id)}/resume`, content ? { content } : {}),
  comment: (id: string, content: string) => teamApi.post(`${goalUrl(id)}/comments`, { content }),
  runChecks: (id: string) => teamApi.post(`${goalUrl(id)}/run-checks`),
  addCheck: (id: string, body: CheckInput) => teamApi.post<GoalCheck>(`${goalUrl(id)}/checks`, body),
  updateCheck: (checkId: string, body: Partial<CheckInput> & { confirmed?: boolean }) => teamApi.patch<GoalCheck>(checkUrl(checkId), body),
  deleteCheck: (checkId: string) => teamApi.del(checkUrl(checkId)),
  approveMerge: (mergeId: string) => teamApi.post(`${mrUrl(mergeId)}/approve`),
  rejectMerge: (mergeId: string, reason: string) => teamApi.post(`${mrUrl(mergeId)}/reject`, { reason }),
};
