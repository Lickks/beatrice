import { useMutation, useQuery } from '@tanstack/react-query';
import { ChevronRight, Clock, Plus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { decodeTeamError, teamApi } from '../api';
import { chatDetailKeys } from '../query/chatKeys';
import { teamQueryClient } from '../query/client';
import { chatApi, type ChatWakeup } from './model';
import { PersonalImWakeupForm } from './PersonalImWakeupForm';

const ACTIVE_RUNS = new Set(['queued', 'deferred', 'dispatched', 'running', 'waiting_local_directory']);

type FollowupRow = Pick<ChatWakeup, 'id' | 'title' | 'status' | 'kind' | 'next_eval_at' | 'expires_at' | 'last_run_status'> & {
  can_retry?: boolean;
  report_state?: string;
};

export function ChatWakeupsPanel({ chatId, archived, personalIm = false }: {
  chatId: string;
  archived: boolean;
  personalIm?: boolean;
}) {
  const { t, i18n } = useTranslation('teamChat');
  const [expanded, setExpanded] = useState(false);
  const [creating, setCreating] = useState(false);
  const endpoint = `/team/v1/me/im/runtime/${encodeURIComponent(chatId)}/followups`;
  const queryKey = personalIm ? ['solo-im-followups', chatId] : chatDetailKeys.wakeups(chatId);
  const { data } = useQuery({
    queryKey,
    queryFn: (): Promise<FollowupRow[]> => personalIm ? teamApi.get(endpoint) : chatApi.wakeups(chatId),
    refetchInterval: personalIm ? 5_000 : false,
  }, teamQueryClient);
  const action = useMutation({
    mutationFn: async ({ row, retry }: { row: FollowupRow; retry: boolean }) => {
      if (personalIm) {
        await teamApi.post(`${endpoint}/${encodeURIComponent(row.id)}/${retry ? 'retry' : 'cancel'}`, {});
      } else if (retry) {
        await chatApi.retryWakeup(chatId, row.id);
      } else {
        await chatApi.cancelWakeup(chatId, row.id);
      }
    },
    onSuccess: () => teamQueryClient.invalidateQueries({ queryKey }),
  }, teamQueryClient);
  if ((!Array.isArray(data) || !data.length) && !personalIm) return null;
  const all = Array.isArray(data) ? data : [];
  const active = all.filter((row) => row.status === 'active');
  const rows = [...active, ...all.filter((row) => row.status !== 'active')];
  return (
    <section className="mb-2 rounded-md border border-[var(--border-default)] text-xs">
      <div className="flex items-center">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
      >
        <Clock size={14} />
        <span className="flex-1">{t('wakeups.heading', { count: active.length })}</span>
        <ChevronRight size={14} className={expanded ? 'rotate-90' : ''} />
      </button>
      {personalIm && !archived && (
        <button type="button" className="shrink-0 px-3 py-2" aria-label={t('personalWakeups.new')}
          onClick={() => { setExpanded(true); setCreating(value => !value); }}><Plus size={14} /></button>
      )}
      </div>
      {creating && (
        <PersonalImWakeupForm endpoint={endpoint} onClose={() => setCreating(false)}
          onCreated={() => { setCreating(false); void teamQueryClient.invalidateQueries({ queryKey }); }} />
      )}
      {expanded && (
        <div className="max-h-44 overflow-auto border-t border-[var(--border-default)] px-3">
          {rows.map((row) => {
            const failed = row.last_run_status === 'failed' && ['fired', 'expired', 'active'].includes(row.status);
            const retry = failed && row.can_retry !== false;
            const awaiting = row.last_run_status && ACTIVE_RUNS.has(row.last_run_status);
            const status = failed ? 'reportFailed' : awaiting ? 'reportPending' : row.status;
            const until = row.kind === 'time' ? row.next_eval_at : row.expires_at;
            return (
              <div className="flex items-center gap-2 border-b border-[var(--border-default)] py-2 last:border-b-0" key={row.id}>
                <div className="min-w-0 flex-1">
                  <p title={row.title} className="truncate text-[var(--text-primary)]">{row.title}</p>
                  <p className="text-[var(--text-secondary)]">
                    {t(`wakeups.${status}`)}
                    {row.report_state === 'sent' && <> · {t('personalWakeups.delivered')}</>}
                    {row.status === 'active' && <> · <time dateTime={until}>{new Date(until).toLocaleString(i18n.resolvedLanguage, {
                      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
                    })}</time></>}
                  </p>
                </div>
                {!archived && (row.status === 'active' || retry) && (
                  <div className="flex shrink-0 flex-wrap justify-end gap-2">
                    {retry && (
                      <button type="button" className="hover:underline" disabled={action.isPending}
                        onClick={() => action.mutate({ row, retry: true })}>{t('wakeups.retry')}</button>
                    )}
                    {row.status === 'active' && (
                      <button type="button" className="hover:underline" disabled={action.isPending}
                        onClick={() => action.mutate({ row, retry: false })}>{t('wakeups.cancel')}</button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {action.error && <p role="alert" className="py-2 text-[var(--error-fg)]">{decodeTeamError(action.error).message}</p>}
        </div>
      )}
    </section>
  );
}
