/**
 * 评论串里的实时运行块（照 Multica inline-comment-run）：
 * 数字员工被某条评论叫起来之后，在那一串的回复框上方显示它这次运行的进度——头像 + 名字、当前在做什么
 * （排队 / 准备 / 最新一步）、每秒走的用时、停止；点「查看执行过程 · N 个步骤」展开步骤列表，
 * 底部「打开完整日志」打开执行记录弹窗。运行失败且时间线里没有对应的「运行报错」系统评论时给「重试」
 * （有系统评论的由它给重试入口，这里不重复）。
 *
 * 步骤只在运行中或展开时才拉（`/runs/{id}/messages?after=0`），之后自己订阅 `run:message` 按 seq 合并；
 * `useIssueDetail` 的 handler 故意忽略 `run:message`，所以不在那里接。
 */
import { AlertCircle, ChevronRight, Clock, ExternalLink, Loader2, RotateCcw, Square } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { useTeamEvents } from '../../events';
import { ActorAvatar } from '../pickers';
import { isActiveRun, type TeamRun, type TeamRunMessage } from '../types';
import { buildTranscript, RunTranscriptDialog, TranscriptRow, useRunActions, type TranscriptItem } from './ExecutionLog';
import { useFailure } from './RunFailureNotice';
import { runElapsedMs, useNow } from './runTime';

const STEP_PAGE = 12;

function mergeMessages(list: TeamRunMessage[], more: TeamRunMessage[]): TeamRunMessage[] {
  const seen = new Set(list.map((m) => m.seq));
  const fresh = more.filter((m) => !seen.has(m.seq));
  return fresh.length ? [...list, ...fresh].sort((a, b) => a.seq - b.seq) : list;
}

const firstLine = (text: string | undefined) => (text ?? '').split('\n').find((l) => l.trim())?.trim().slice(0, 140) ?? '';

/** 最新一步的一句话：还没回结果的工具调用优先，其次最后一条有内容的事件 */
function stepSummary(items: TranscriptItem[], t: (key: string) => string): string | null {
  const item = items.findLast((i) => i.kind === 'tool' && i.output == null) ?? items.findLast((i) => i.kind !== 'text' || i.content?.trim());
  if (!item) return null;
  if (item.kind === 'tool') return (item.toolName ?? '').split('__').pop() || t('inline.tool');
  if (item.kind === 'error') return t('inline.error');
  return firstLine(item.content) || (item.kind === 'thinking' ? t('inline.thinking') : t('inline.message'));
}

/**
 * 这个任务上该在评论串里画运行块的运行：进行中的（已延后的不算，它还没开始）；
 * 失败的只在时间线里没有对应「运行报错」系统评论、且是该数字员工最近一次运行时才画（要给重试）。
 */
export function inlineRunsOf(runs: TeamRun[], sourceRunIds: ReadonlySet<string>): TeamRun[] {
  const newest = new Map<string, string>();
  for (const r of runs) {
    const cur = newest.get(r.employee_id);
    if (!cur || r.created_at > cur) newest.set(r.employee_id, r.created_at);
  }
  return runs
    .filter((r) =>
      r.status === 'failed' ? !sourceRunIds.has(r.id) && newest.get(r.employee_id) === r.created_at : r.status !== 'deferred' && isActiveRun(r),
    )
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export function InlineRunBlock({ run, onChanged }: { run: TeamRun; onChanged: () => void }) {
  const { t } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const failure = useFailure();
  const actions = useRunActions(onChanged);
  const active = isActiveRun(run);
  const now = useNow(active);
  const [expanded, setExpanded] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [limit, setLimit] = useState(STEP_PAGE);
  const [messages, setMessages] = useState<TeamRunMessage[]>([]);
  const [load, setLoad] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');

  const fetchMessages = useCallback(() => {
    setLoad('loading');
    teamApi
      .get<TeamRunMessage[]>(`/team/v1/runs/${run.id}/messages?after=0`)
      .then((list) => {
        setMessages((cur) => mergeMessages(cur, Array.isArray(list) ? list : []));
        setLoad('done');
      })
      .catch(() => setLoad('error'));
  }, [run.id]);
  // 运行中或展开才拉；进行中的运行之后靠 run:message 推
  const wanted = run.status === 'running' || expanded;
  useEffect(() => {
    if (wanted && load === 'idle') fetchMessages();
  }, [wanted, load, fetchMessages]);
  useTeamEvents((e) => {
    if (e.type !== 'run:message') return;
    const m = e.payload as unknown as TeamRunMessage | undefined;
    if (m?.run_id === run.id) setMessages((cur) => mergeMessages(cur, [m]));
  });
  useEffect(() => {
    if (actions.failures) setStopping(false);
  }, [actions.failures]);

  const items = useMemo(() => buildTranscript(messages, run, t), [messages, run, t]);
  const failed = run.status === 'failed' ? failure(run.failure_reason, run.error) : null;
  const headline = failed
    ? failed.label
    : run.status === 'queued'
      ? t('inline.queued')
      : run.status === 'dispatched'
        ? t('inline.starting')
        : run.status === 'waiting_local_directory'
          ? t('inline.waitingDirectory')
          : (stepSummary(items, t as (key: string) => string) ?? t('inline.waitingResponse'));
  const elapsed = runElapsedMs(run, now);
  const stepLabel = items.length > 0 ? t('inline.steps', { count: items.length }) : '';
  const shown = items.slice(-limit);
  const iconButton =
    'flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-50';
  return (
    <section
      aria-label={t('inline.label', { name: run.employee_name })}
      className="ml-8 mb-2 mt-1 rounded-lg border border-[var(--border-default)] px-3 py-1.5"
      data-inline-run={run.id}
      data-inline-status={run.status}
    >
      <div className="flex min-h-7 min-w-0 items-center gap-2 text-xs">
        <ActorAvatar name={run.employee_name} type="employee" id={run.employee_id} working={run.status === 'running'} hoverCard className="h-5 w-5" />
        <span className="max-w-[30%] shrink-0 truncate font-medium">{run.employee_name}</span>
        <span
          role="status"
          data-inline-summary
          className={cn('flex min-w-0 flex-1 items-center gap-1.5', failed ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}
        >
          {failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          ) : run.status === 'running' || run.status === 'dispatched' ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
          ) : (
            <Clock className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="truncate" title={headline}>
            {headline}
          </span>
        </span>
        {elapsed != null && (
          <span className="shrink-0 tabular-nums text-[var(--text-secondary)]" data-inline-timer>
            {formatSessionDuration(elapsed, tc)}
          </span>
        )}
        {active && (
          <button
            type="button"
            className={iconButton}
            aria-label={stopping ? t('inline.stopping') : t('stop')}
            title={stopping ? t('inline.stopping') : t('stop')}
            disabled={stopping}
            onClick={() => void actions.stop(run).then((ok) => ok && setStopping(true))}
          >
            {stopping ? <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" /> : <Square className="h-3.5 w-3.5" />}
          </button>
        )}
        {run.status === 'failed' && (
          <button type="button" className={iconButton} disabled={actions.retrying(run)} onClick={() => actions.retry(run)}>
            {actions.retrying(run) ? <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" /> : <RotateCcw className="h-3.5 w-3.5" />}
            {t('retry')}
          </button>
        )}
      </div>
      <button
        type="button"
        className="mt-0.5 flex items-center gap-1 py-0.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRight className={cn('h-3 w-3', expanded && 'rotate-90')} />
        {t('inline.viewActivity')}
        {stepLabel && <span className="text-[var(--text-tertiary)]"> · {stepLabel}</span>}
      </button>
      {expanded && (
        <div className="mt-1 min-w-0" data-inline-steps>
          {load === 'loading' && items.length === 0 && <p className="text-xs text-[var(--text-secondary)]">{t('inline.loading')}</p>}
          {load === 'error' && (
            <div role="alert" className="text-xs text-[var(--error-fg)]">
              {t('inline.loadFailed')}
              <button type="button" className="ml-2 underline" onClick={fetchMessages}>
                {t('inline.tryAgain')}
              </button>
            </div>
          )}
          {load === 'done' && items.length === 0 && <p className="text-xs text-[var(--text-secondary)]">{t('inline.empty')}</p>}
          {items.length > limit && (
            <button type="button" className="py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]" onClick={() => setLimit((n) => n + STEP_PAGE)}>
              {t('inline.showEarlier', { count: items.length - limit })}
            </button>
          )}
          <ul>
            {shown.map((item, i) => (
              <TranscriptRow
                key={item.seq}
                item={item}
                index={items.length - shown.length + i + 1}
                blockKey={`inline:${run.id}`}
                active={active}
                nextAt={shown[i + 1]?.at}
              />
            ))}
          </ul>
          <button
            type="button"
            className="flex items-center gap-1 py-1.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            onClick={() => setLogOpen(true)}
          >
            {t('inline.fullLog')}
            <ExternalLink className="h-3 w-3" />
          </button>
        </div>
      )}
      {logOpen && <RunTranscriptDialog run={run} onClose={() => setLogOpen(false)} onChanged={onChanged} />}
    </section>
  );
}
