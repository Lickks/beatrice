/**
 * 执行日志（第 6 项的界面，照 Multica execution-log-section + issue-runs-dialog）：
 * 进行中的运行在上，历史收在「显示历史运行（N）」下；每行：数字员工、触发来源、状态、时间。
 * 停止任何成员都能按（ADR-0007，公开留痕）；失败 / 取消的可重试；「查看记录」打开执行记录弹窗。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowDownUp, ChevronDown, ChevronRight, RotateCcw, ScrollText, Square } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../../api';
import { useTeamEvents } from '../../events';
import { ActorAvatar } from '../pickers';
import { ACTIVE_RUN_STATUSES, type TeamRun, type TeamRunMessage } from '../types';

function when(run: TeamRun, locale: string): string {
  const iso = run.completed_at ?? run.started_at ?? run.created_at;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function isActiveRun(run: TeamRun): boolean {
  return ACTIVE_RUN_STATUSES.includes(run.status);
}

function RunRow({
  run,
  onTranscript,
  onChanged,
}: {
  run: TeamRun;
  onTranscript: (run: TeamRun) => void;
  onChanged: () => void;
}) {
  const { t, i18n } = useTranslation('teamRuns');
  const dialog = useOptionalConfirmDialog();
  const [error, setError] = useState<string | null>(null);
  const active = isActiveRun(run);
  const retryable = run.status === 'failed' || run.status === 'cancelled';
  const call = async (path: string) => {
    try {
      await teamApi.post(path);
      setError(null);
      onChanged();
    } catch (e) {
      setError(decodeTeamError(e).message);
    }
  };
  return (
    <div className="group py-1.5" data-run-id={run.id} data-run-status={run.status}>
      <div className="flex items-center gap-2 text-xs">
        <ActorAvatar name={run.employee_name} type="employee" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">{run.employee_name}</span>
          <span className="text-[var(--text-tertiary)]"> · {t(`trigger.${run.trigger_source}`, { defaultValue: run.trigger_source })}</span>
        </span>
        <span
          className={cn(
            'shrink-0',
            run.status === 'failed' ? 'text-[var(--error-fg)]' : active ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
          )}
        >
          {t(`status.${run.status}`, { defaultValue: run.status })}
        </span>
      </div>
      <div className="flex items-center gap-1 pl-6 text-xs text-[var(--text-tertiary)]">
        <span className="min-w-0 flex-1 truncate">
          {when(run, i18n.language)}
          {run.status === 'cancelled' && run.cancelled_by_name ? ` · ${t('cancelledBy', { name: run.cancelled_by_name })}` : ''}
          {run.status === 'failed' && run.failure_reason ? ` · ${t(`failure.${run.failure_reason}`, { defaultValue: run.failure_reason })}` : ''}
        </span>
        {active && (
          <button
            type="button"
            aria-label={t('stop')}
            title={t('stop')}
            className="flex items-center gap-0.5 rounded px-1 py-0.5 hover:bg-[var(--surface-hover)]"
            onClick={async () => {
              const ok = dialog
                ? await dialog.confirm({
                    title: t('stopTitle'),
                    description: t('stopDescription', { name: run.employee_name }),
                    confirmText: t('stop'),
                    confirmVariant: 'destructive',
                  })
                : true;
              if (ok) void call(`/team/v1/runs/${run.id}/cancel`);
            }}
          >
            <Square className="h-3 w-3" />
            {t('stop')}
          </button>
        )}
        {retryable && (
          <button
            type="button"
            aria-label={t('retry')}
            className="flex items-center gap-0.5 rounded px-1 py-0.5 hover:bg-[var(--surface-hover)]"
            onClick={() => void call(`/team/v1/runs/${run.id}/retry`)}
          >
            <RotateCcw className="h-3 w-3" />
            {t('retry')}
          </button>
        )}
        <button
          type="button"
          aria-label={t('transcript')}
          className="flex items-center gap-0.5 rounded px-1 py-0.5 hover:bg-[var(--surface-hover)]"
          onClick={() => onTranscript(run)}
        >
          <ScrollText className="h-3 w-3" />
          {t('transcript')}
        </button>
      </div>
      {error && <div className="pl-6 text-xs text-[var(--error-fg)]">{error}</div>}
    </div>
  );
}

export function ExecutionLog({ runs, onChanged }: { runs: TeamRun[]; onChanged: () => void }) {
  const { t } = useTranslation('teamRuns');
  const [showHistory, setShowHistory] = useState(false);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const active = runs.filter(isActiveRun);
  const past = runs.filter((r) => !isActiveRun(r));
  return (
    <section className="border-t border-[var(--border-default)] px-4 py-3" aria-label={t('title')}>
      <h2 className="mb-1 text-xs font-medium text-[var(--text-secondary)]">{t('title')}</h2>
      {runs.length === 0 && <p className="text-xs text-[var(--text-tertiary)]">{t('empty')}</p>}
      {active.map((r) => (
        <RunRow key={r.id} run={r} onTranscript={setTranscript} onChanged={onChanged} />
      ))}
      {past.length > 0 && (
        <>
          <button
            type="button"
            className="flex items-center gap-1 py-1 text-xs text-[var(--text-secondary)] hover:underline"
            onClick={() => setShowHistory((v) => !v)}
          >
            {showHistory ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            {t('history', { count: past.length })}
          </button>
          {showHistory && past.map((r) => <RunRow key={r.id} run={r} onTranscript={setTranscript} onChanged={onChanged} />)}
        </>
      )}
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// 执行记录弹窗
// ---------------------------------------------------------------------------

function MessageItem({ m }: { m: TeamRunMessage }) {
  const { t } = useTranslation('teamRuns');
  const [open, setOpen] = useState(false);
  const isTool = Boolean(m.tool) || m.type.startsWith('tool');
  const isError = m.type === 'error';
  const hasDetail = m.input != null || Boolean(m.output);
  return (
    <li className="border-b border-[var(--border-default)] py-1.5 text-xs" data-seq={m.seq} data-type={m.type}>
      <div className="flex items-center gap-2">
        <span
          className={cn(
            'rounded px-1 font-mono',
            isError ? 'bg-[var(--error-bg)] text-[var(--error-fg)]' : 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
          )}
        >
          {isTool && m.tool ? m.tool : t(`message.${m.type}`, { defaultValue: m.type })}
        </span>
        {m.created_at && <span className="text-[var(--text-tertiary)]">{new Date(m.created_at).toLocaleTimeString()}</span>}
        {hasDetail && (
          <button type="button" className="ml-auto text-[var(--text-tertiary)] hover:underline" onClick={() => setOpen((v) => !v)}>
            {open ? t('hideDetail') : t('showDetail')}
          </button>
        )}
      </div>
      {m.content && <p className={cn('mt-1 whitespace-pre-wrap break-words', isError && 'text-[var(--error-fg)]')}>{m.content}</p>}
      {open && (
        <div className="mt-1 flex flex-col gap-1">
          {m.input != null && (
            <pre className="max-h-60 overflow-auto rounded bg-[var(--surface-chip)] p-2 font-mono text-[11px]">
              {typeof m.input === 'string' ? m.input : JSON.stringify(m.input, null, 2)}
            </pre>
          )}
          {m.output && (
            <pre className="max-h-60 overflow-auto rounded bg-[var(--surface-chip)] p-2 font-mono text-[11px]">{m.output}</pre>
          )}
        </div>
      )}
    </li>
  );
}

export function RunTranscriptDialog({ run, onClose }: { run: TeamRun | null; onClose: () => void }) {
  const { t, i18n } = useTranslation('teamRuns');
  const [detail, setDetail] = useState<TeamRun | null>(null);
  const [messages, setMessages] = useState<TeamRunMessage[]>([]);
  const [newestFirst, setNewestFirst] = useState(false);
  const runId = run?.id;

  const loadDetail = useCallback(() => {
    if (!runId) return;
    teamApi.get<TeamRun>(`/team/v1/runs/${runId}`).then(setDetail).catch(() => {});
  }, [runId]);

  useEffect(() => {
    setDetail(null);
    setMessages([]);
    if (!runId) return;
    loadDetail();
    teamApi
      .get<TeamRunMessage[]>(`/team/v1/runs/${runId}/messages?after=0`)
      .then((list) => setMessages(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, [runId, loadDetail]);

  useTeamEvents((e) => {
    if (!runId) return;
    const p = (e.payload ?? {}) as Record<string, unknown>;
    if (e.type === 'run:message' && p.run_id === runId) {
      const m = p as unknown as TeamRunMessage;
      setMessages((list) => (list.some((x) => x.seq === m.seq) ? list : [...list, m].sort((a, b) => a.seq - b.seq)));
    } else if (e.type.startsWith('run:') && p.id === runId) {
      loadDetail();
    }
  });

  const shown = newestFirst ? [...messages].reverse() : messages;
  const view = detail ?? run;
  return (
    <Dialog.Root open={Boolean(run)} onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-[80vh] w-[760px] max-w-[calc(100vw-32px)] flex-col p-4"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <div className="flex items-center gap-2 pb-2">
            <Dialog.Title className="min-w-0 flex-1 truncate text-sm font-medium">
              {t('transcriptTitle', { name: view?.employee_name ?? '' })}
              {view && (
                <span className="ml-2 text-xs font-normal text-[var(--text-tertiary)]">
                  {t(`status.${view.status}`, { defaultValue: view.status })} · {when(view, i18n.language)}
                </span>
              )}
            </Dialog.Title>
            <button
              type="button"
              aria-pressed={newestFirst}
              className="flex h-7 items-center gap-1 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]"
              onClick={() => setNewestFirst((v) => !v)}
            >
              <ArrowDownUp className="h-3.5 w-3.5" />
              {newestFirst ? t('newestFirst') : t('oldestFirst')}
            </button>
            <Dialog.Close className="h-7 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]">{t('close')}</Dialog.Close>
          </div>
          {view?.error && (
            <p className="mb-2 whitespace-pre-wrap rounded-md bg-[var(--error-bg)] p-2 text-xs text-[var(--error-fg)]">{view.error}</p>
          )}
          <ul className="min-h-0 flex-1 overflow-auto" aria-label={t('transcript')}>
            {shown.map((m) => (
              <MessageItem key={m.seq} m={m} />
            ))}
            {messages.length === 0 && <li className="py-4 text-xs text-[var(--text-tertiary)]">{t('noMessages')}</li>}
          </ul>
          {view?.result_output && (
            <div className="mt-2 max-h-40 overflow-auto rounded-md border border-[var(--border-default)] p-2 text-xs">
              <div className="mb-1 font-medium">{t('result')}</div>
              <p className="whitespace-pre-wrap">{view.result_output}</p>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
