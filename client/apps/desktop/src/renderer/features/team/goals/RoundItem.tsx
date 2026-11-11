/**
 * 「进展」里的一轮（目标闭环的一轮：负责人推进 → 等目标下其它运行跑完 → 评估）。
 * 进行中的轮展开成一块，这一轮的运行按负责人、任务、评估排：在跑的是任务页同款实时运行卡（InlineRunBlock），
 * 跑完的收成一行（用时 +「执行过程」）。跑完的轮收成一行「第几轮 · 推进 / … · 评估结论 · 有没有进展 · 用了多少」，
 * 点「展开」看这一轮的运行、评估结论和交的审计。
 */
import { AlertCircle, CheckCircle2, ListChecks, Loader2, XCircle } from 'lucide-react';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { cn } from '@/lib/utils';

import { ActorAvatar } from '../avatar/ActorAvatar';
import { InlineRunBlock } from '../issues/detail/InlineRunBlock';
import { runElapsedMs } from '../issues/detail/runTime';
import { isActiveRun, type TeamRun } from '../issues/types';
import { teamPath, useTeamSpaceId } from '../nav';
import { fmtTokens } from '../usage/model';
import type { GoalIssue, GoalIteration } from './model';

const RunTranscriptDialog = lazy(() => import('../issues/detail/ExecutionLog').then((m) => ({ default: m.RunTranscriptDialog })));

export type RoundRunRole = 'leader' | 'task' | 'evaluation';

/**
 * 这一轮的运行：负责人的是 `run_id`，评估的是 `evaluation_run_id`；任务的是目标下任务上、这一轮开始到结束之间建的运行
 * （一轮要等目标下其它运行跑完才结算，任务运行不会跨轮），按建的先后排。
 */
export function roundRuns(it: GoalIteration, runs: TeamRun[]): { run: TeamRun; role: RoundRunRole }[] {
  const byId = (id: string | null) => (id ? runs.find((r) => r.id === id) : undefined);
  const leader = byId(it.run_id);
  const evaluation = byId(it.evaluation_run_id);
  const from = Date.parse(it.started_at);
  const to = it.finished_at ? Date.parse(it.finished_at) : Infinity;
  const tasks = runs
    .filter((r) => r.issue_id && r !== leader && r !== evaluation && Date.parse(r.created_at) >= from && Date.parse(r.created_at) <= to)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  return [
    ...(leader ? [{ run: leader, role: 'leader' as const }] : []),
    ...tasks.map((run) => ({ run, role: 'task' as const })),
    ...(evaluation ? [{ run: evaluation, role: 'evaluation' as const }] : []),
  ];
}

const LIVE_PHASES = new Set(['running', 'work', 'evaluating']);

/** 跑完的运行一行：状态图标、任务编号 / 评估、谁、做了什么、用时、「执行过程」 */
function RunLine({ run, role, prefix, text, onTranscript }: {
  run: TeamRun;
  role: RoundRunRole;
  prefix: ReactNode;
  text: string;
  onTranscript: (run: TeamRun) => void;
}) {
  const { t } = useTranslation('teamGoals');
  const { t: tc } = useTranslation();
  const elapsed = runElapsedMs(run, Date.now());
  const Icon = run.status === 'failed' ? AlertCircle : run.status === 'cancelled' ? XCircle : role === 'evaluation' ? ListChecks : CheckCircle2;
  return (
    <div className="flex min-h-7 min-w-0 items-center gap-2 text-xs text-[var(--text-secondary)]" data-round-run={role} data-run-status={run.status}>
      <Icon className={cn('h-3.5 w-3.5 shrink-0', run.status === 'failed' ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]')} />
      {prefix}
      <ActorAvatar name={run.employee_name} type="employee" id={run.employee_id} hoverCard size="sm" />
      <span className="max-w-[30%] shrink-0 truncate font-medium text-[var(--text-primary)]">{run.employee_name}</span>
      <span className="min-w-0 flex-1 truncate" title={text}>
        {text}
      </span>
      {elapsed != null && <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">{formatSessionDuration(elapsed, tc)}</span>}
      <button type="button" className="shrink-0 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]" onClick={() => onTranscript(run)}>
        {t('round.transcript')}
      </button>
    </div>
  );
}

export function RoundItem({ iteration: it, runs, issues, live, onChanged }: {
  iteration: GoalIteration;
  runs: TeamRun[];
  issues: GoalIssue[];
  /** 目标还在推进（取消 / 达成后没收尾的轮也按跑完画） */
  live: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation('teamGoals');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const inProgress = live && LIVE_PHASES.has(it.phase);

  const bits = [t('iteration.seq', { n: it.seq }), t(`iteration.role.${it.role}`)];
  if (inProgress) bits.push(t(it.phase === 'evaluating' ? 'round.evaluating' : 'round.running'));
  else {
    if (it.verdict) bits.push(t(`evaluation.verdict.${it.verdict.verdict}`) + (it.total ? ` ${it.passed ?? 0} / ${it.total}` : ''));
    else if (it.submission) bits.push(t('iteration.submitted'));
    if (it.phase === 'abandoned') bits.push(t('iteration.abandoned'));
    else if (it.progress === true) bits.push(t('iteration.progress'));
    else if (it.progress === false) bits.push(t('iteration.noProgress'));
  }
  if (it.tokens) bits.push(`${fmtTokens(it.tokens)} tokens`);
  const full = [it.verdict?.summary, it.submission].filter((x): x is string => !!x?.trim()).join('\n\n');
  const entries = roundRuns(it, runs);
  const expanded = inProgress || open;

  const issueOf = (run: TeamRun) => issues.find((i) => i.id === run.issue_id);
  const prefixOf = (run: TeamRun, role: RoundRunRole) => {
    if (role === 'evaluation') return <span className="shrink-0">{t('round.evaluation')}</span>;
    const issue = role === 'task' ? issueOf(run) : undefined;
    if (!issue) return null;
    return (
      <button
        type="button"
        className="shrink-0 tabular-nums text-[var(--text-secondary)] hover:underline"
        onClick={() => navigate(teamPath(spaceId, `issues/${issue.id}`))}
      >
        {issue.identifier}
      </button>
    );
  };
  const textOf = (run: TeamRun, role: RoundRunRole) => {
    const what =
      role === 'leader'
        ? t('round.leader')
        : role === 'task'
          ? (issueOf(run)?.title ?? '')
          : it.verdict
            ? t(`evaluation.verdict.${it.verdict.verdict}`) + (it.total ? ` ${it.passed ?? 0} / ${it.total}` : '')
            : '';
    return run.status === 'failed' ? [what, t('round.failed')].filter(Boolean).join(' · ') : what;
  };

  return (
    <li className="text-13 text-[var(--text-secondary)]" data-update-kind="iteration" data-round-live={inProgress || undefined}>
      <div className="flex items-center gap-2">
        {inProgress ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--text-primary)] motion-reduce:animate-none" aria-hidden />
        ) : (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text-tertiary)]" aria-hidden />
        )}
        <span className={cn('min-w-0 flex-1 truncate text-[var(--text-primary)]', inProgress && 'font-medium')}>{bits.join(' · ')}</span>
        {!inProgress && (entries.length > 0 || full) && (
          <button type="button" className="shrink-0 text-xs text-[var(--text-tertiary)] hover:text-[var(--text-primary)]" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? t('timeline.collapse') : t('timeline.expand')}
          </button>
        )}
        <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{new Date(it.started_at).toLocaleString()}</span>
      </div>
      {expanded && (entries.length > 0 || (!inProgress && full)) && (
        <div className="ml-[3px] mt-1.5 border-l border-[var(--border-default)] pl-4" data-round-runs>
          {entries.map(({ run, role }) =>
            isActiveRun(run) ? (
              <InlineRunBlock key={run.id} run={run} onChanged={onChanged} prefix={prefixOf(run, role)} />
            ) : (
              <RunLine key={run.id} run={run} role={role} prefix={prefixOf(run, role)} text={textOf(run, role)} onTranscript={setTranscript} />
            ),
          )}
          {!inProgress && full && (
            <div className="mt-1 text-sm text-[var(--text-primary)]">
              <MarkdownRenderer content={full} workingDir="" />
            </div>
          )}
        </div>
      )}
      {transcript && (
        <Suspense fallback={null}>
          <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} onChanged={onChanged} />
        </Suspense>
      )}
    </li>
  );
}
