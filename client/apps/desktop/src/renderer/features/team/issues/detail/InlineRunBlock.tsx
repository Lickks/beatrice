/**
 * 评论串里的实时运行块（照 Multica inline-comment-run）：
 * 数字员工被某条评论叫起来之后，在那一串的回复框上方显示它这次运行的进度——头像 + 名字、当前在做什么
 * （排队 / 准备 / 最新一步）、每秒走的用时、停止；点「查看执行过程 · N 个步骤」展开步骤列表，
 * 底部「打开完整日志」打开执行记录弹窗。运行失败且时间线里没有对应的「运行报错」系统评论时，行下面给失败卡片
 * （原因、处理建议、重试 / 换模型分组；有系统评论的由它给入口，这里不重复）。
 * 目标详情「进展」里进行中的那一轮也用它画这一轮在跑的运行（见 goals/RoundItem.tsx），头像前标任务编号或「评估」。
 * 运行结束没留评论时的最终输出不在这里画：服务端在运行完成时已把它补成一条评论（`_fallback_comment`），运行列表里也没有输出字段。
 *
 * 步骤只在运行中、展开或打开完整日志时才拉（`/runs/{id}/messages?after=0`），之后读 `["run-messages", runId]` 缓存，
 * 实时的 `run:message` 由 realtime 层并进缓存（见 runMessages.ts）。只画最后 12 步，「显示更早」每次多 12 步。
 */
import { AlertCircle, ChevronRight, Clock, ExternalLink, Loader2, Square } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { cn } from '@/lib/utils';

import { TeamTip } from '../../components/TeamTip';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import { isActiveRun, type TeamRun } from '../types';
import { RunTranscriptDialog, TranscriptRow, useRunActions, useTranscriptItems, type TranscriptItem } from './ExecutionLog';
import { RunFailureNotice, useFailure } from './RunFailureNotice';
import { useRunMessages } from './runMessages';
import { useRunCardMotion } from './runMotion';
import { runElapsedMs, useNow } from './runTime';

const STEP_PAGE = 12;
/** 排队原因（控制面 wait_reason）→ 说给人听的那句；没有原因就是「等待可用的数字员工」 */
const QUEUED_TEXT: Record<string, string> = { node_busy: 'inline.nodeBusy', goal_paused: 'inline.goalPaused' };

/** 进行中的运行的用时：每秒走，只有它自己重渲染（步骤列表不跟着重画） */
function InlineTimer({ run }: { run: TeamRun }) {
  const { t: tc } = useTranslation();
  const elapsed = runElapsedMs(run, useNow(isActiveRun(run)));
  if (elapsed == null) return null;
  return (
    <span className="shrink-0 tabular-nums text-[var(--text-secondary)]" data-inline-timer>
      {formatSessionDuration(elapsed, tc)}
    </span>
  );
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

/** `prefix` 画在头像前（目标「进展」里标这次运行是哪个任务的、是不是评估） */
export function InlineRunBlock({ run, onChanged, prefix }: { run: TeamRun; onChanged: () => void; prefix?: ReactNode }) {
  const { t } = useTranslation('teamRuns');
  const failure = useFailure();
  const actions = useRunActions(onChanged);
  const active = isActiveRun(run);
  const [expanded, setExpanded] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [limit, setLimit] = useState(STEP_PAGE);
  const motionRef = useRunCardMotion(run.id, run.status);
  // 运行中、展开或开着完整日志才拉；进行中的运行之后靠 run:message 推进缓存
  const { messages, load, reload: fetchMessages } = useRunMessages(run.id, run.status === 'running' || expanded || logOpen, run.status === 'running');
  useEffect(() => {
    if (actions.failures) setStopping(false);
  }, [actions.failures]);

  const items = useTranscriptItems(messages, run, t);
  const failed = run.status === 'failed' ? failure(run.failure_reason, run.error) : null;
  // 失败的具体原因、处理建议和「重试 / 换模型分组」在下面的失败卡片里；这一行只说出错了
  const headline = failed
    ? t('inline.error')
    : run.status === 'queued'
      ? t(QUEUED_TEXT[run.wait_reason ?? ''] ?? 'inline.queued')
      : run.status === 'dispatched'
        ? t('inline.starting')
        : run.status === 'waiting_local_directory'
          ? t('inline.waitingDirectory')
          : (stepSummary(items, t as (key: string) => string) ?? t('inline.waitingResponse'));
  const stepLabel = items.length > 0 ? t('inline.steps', { count: items.length }) : '';
  const shown = items.slice(-limit);
  const iconButton =
    'flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-50';
  return (
    <section
      ref={motionRef}
      aria-label={t('inline.label', { name: run.employee_name })}
      className="mb-2 mt-1 rounded-lg border border-[var(--border-default)] px-3 py-1.5"
      data-inline-run={run.id}
      data-inline-status={run.status}
    >
      <div className="flex min-h-7 min-w-0 items-center gap-2 text-xs">
        {prefix}
        <ActorAvatar name={run.employee_name} type="employee" id={run.employee_id} hoverCard size="sm" />
        <span className="max-w-[30%] shrink-0 truncate font-medium">{run.employee_name}</span>
        <span
          role="status"
          data-inline-summary
          data-run-status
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
        <InlineTimer run={run} />
        {active && (
          <TeamTip text={stopping ? t('inline.stopping') : t('stop')}>
            <span className="inline-flex">
              <button
                type="button"
                className={iconButton}
                aria-label={stopping ? t('inline.stopping') : t('stop')}
                disabled={stopping}
                onClick={() => void actions.stop(run).then((ok) => ok && setStopping(true))}
              >
                {stopping ? <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" /> : <Square className="h-3.5 w-3.5" />}
              </button>
            </span>
          </TeamTip>
        )}
      </div>
      {run.status === 'failed' && (
        <RunFailureNotice
          className="mt-1.5"
          reason={run.failure_reason}
          raw={run.error}
          runId={run.id}
          employee={{ id: run.employee_id, name: run.employee_name }}
          retrying={actions.retrying(run)}
          onRetry={(fresh) => actions.retry(run, fresh)}
        />
      )}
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
          <div role="list">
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
          </div>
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
