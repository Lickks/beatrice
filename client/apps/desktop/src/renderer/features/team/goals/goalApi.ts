import { teamApi } from '../api';

const goalUrl = (id: string) => `/team/v1/goals/${encodeURIComponent(id)}`;
const ledgerUrl = (id: string) => `/team/v1/goal-ledger/${encodeURIComponent(id)}`;

export const goalApi = {
  patch: (id: string, body: Record<string, unknown>) => teamApi.patch(goalUrl(id), body),
  answer: (entryId: string, answer: string) => teamApi.post(`${ledgerUrl(entryId)}/answer`, { answer }),
  resume: (id: string, content?: string) => teamApi.post(`${goalUrl(id)}/resume`, content ? { content } : {}),
  comment: (id: string, content: string) => teamApi.post(`${goalUrl(id)}/comments`, { content }),
};
