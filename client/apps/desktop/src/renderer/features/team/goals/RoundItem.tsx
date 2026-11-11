/**
 * 「进展」里的一轮（目标闭环的一轮：负责人推进 → 等目标下其它运行跑完 → 评估）。轮的标题行是 DisclosureRow：
 * 进行中的轮箭头位置是转圈、一直展开；跑完的轮默认收起，点开看。展开后这一轮的运行按负责人、任务、评估排，
 * 每行都是 状态图标 → 头像 → 名字 → 小标签（推进 / 任务编号 / 评估）→ 在干什么，头像在同一列：
 * 在跑的是任务页同款实时运行卡（InlineRunBlock），跑完的是一行（用时 +「执行过程」）。
 * 评估那一行下面直接写一句结论；负责人交的完成审计挂在负责人那一行下面，点「查看完成审计」才展开。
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
import { DisclosureRow, SubToggle } from './GoalSections';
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
const TAG = 'shrink-0 rounded bg-[var(--surface-hover)] px-1.5 py-0.5 text-xs text-[var(--text-secondary)]';

/** 跑完的运行一行：状态图标、头像、名字、小标签、做了什么、用时、「执行过程」；`children` 在名字下面对齐 */
function RunLine({ run, role, tag, text, onTranscript, children }: {
  run: TeamRun;
  role: RoundRunRole;
  tag: ReactNode;
  text: string;
  onTranscript: (run: TeamRun) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation('teamGoals');
  const { t: tc } = useTranslation();
  const elapsed = runElapsedMs(run, Date.now());
  const Icon = run.status === 'failed' ? AlertCircle : run.status === 'cancelled' ? XCircle : role === 'evaluation' ? ListChecks : CheckCircle2;
  return (
    <div className="py-1" data-round-run={role} data-run-status={run.status}>
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <Icon size={16} className={cn('shrink-0', run.status === 'failed' ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]')} aria-hidden />
        <ActorAvatar name={run.employee_name} type="employee" id={run.employee_id} hoverCard size="sm" />
        <span className="max-w-[30%] shrink-0 truncate font-medium">{run.employee_name}</span>
        {tag}
        <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]" title={text}>
          {text}
        </span>
        {elapsed != null && <span className="shrink-0 text-xs tabular-nums text-[var(--text-tertiary)]">{formatSessionDuration(elapsed, tc)}</span>}
        <button type="button" className="shrink-0 text-13 text-[var(--text-secondary)] hover:text-[var(--text-primary)]" onClick={() => onTranscript(run)}>
          {t('round.transcript')}
        </button>
      </div>
      {children && <div className="pl-12">{children}</div>}
    </div>
  );
}

/** 负责人交的完成审计：默认收起 */
function Audit({ text }: { text: string }) {
  const { t } = useTranslation('teamGoals');
  const [open, setOpen] = useState(false);
  return (
    <>
      <SubToggle label={t('round.audit')} open={open} onToggle={() => setOpen((v) => !v)} />
      {open && (
        <div className="text-sm">
          <MarkdownRenderer content={text} workingDir="" />
        </div>
      )}
    </>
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

  const verdictText = it.verdict ? t(`evaluation.verdict.${it.verdict.verdict}`) + (it.total ? ` ${it.passed ?? 0} / ${it.total}` : '') : '';
  const bits = [t(`iteration.role.${it.role}`)];
  if (inProgress) bits.push(t(it.phase === 'evaluating' ? 'round.evaluating' : 'round.running'));
  else {
    if (verdictText) bits.push(verdictText);
    else if (it.submission) bits.push(t('iteration.submitted'));
    if (it.phase === 'abandoned') bits.push(t('iteration.abandoned'));
    else if (it.progress === true) bits.push(t('iteration.progress'));
    else if (it.progress === false) bits.push(t('iteration.noProgress'));
  }
  if (it.tokens) bits.push(`${fmtTokens(it.tokens)} tokens`);
  const entries = roundRuns(it, runs);
  const audit = it.submission.trim();
  const verdictSummary = it.verdict?.summary?.trim() ?? '';
  const hasLeader = entries.some((e) => e.role === 'leader');
  const hasEvaluation = entries.some((e) => e.role === 'evaluation');
  const expandable = entries.length > 0 || !!audit || !!verdictSummary;
  const expanded = inProgress || open;

  const issueOf = (run: TeamRun) => issues.find((i) => i.id === run.issue_id);
  const tagOf = (run: TeamRun, role: RoundRunRole) => {
    if (role !== 'task') return <span className={TAG}>{t(role === 'leader' ? 'round.leader' : 'round.evaluation')}</span>;
    const issue = issueOf(run);
    if (!issue) return null;
    return (
      <button type="button" className={cn(TAG, 'tabular-nums hover:text-[var(--text-primary)]')} onClick={() => navigate(teamPath(spaceId, `issues/${issue.id}`))}>
        {issue.identifier}
      </button>
    );
  };
  const textOf = (run: TeamRun, role: RoundRunRole) => {
    const what = role === 'task' ? (issueOf(run)?.title ?? '') : role === 'evaluation' ? verdictText : '';
    return run.status === 'failed' ? [what, t('round.failed')].filter(Boolean).join(' · ') : what;
  };
  const below = (role: RoundRunRole) =>
    role === 'leader' && audit ? (
      <Audit text={audit} />
    ) : role === 'evaluation' && verdictSummary && !inProgress ? (
      <p className="mt-0.5 whitespace-pre-wrap break-words text-sm text-[var(--text-secondary)]">{verdictSummary}</p>
    ) : null;

  return (
    <li data-update-kind="iteration" data-round-live={inProgress || undefined}>
      <DisclosureRow
        title={t('iteration.seq', { n: it.seq })}
        summary={bits.join(' · ')}
        meta={new Date(it.started_at).toLocaleString()}
        strong
        open={expanded}
        onToggle={!inProgress && expandable ? () => setOpen((v) => !v) : undefined}
        lead={
          inProgress ? (
            <Loader2 size={14} className="animate-spin text-[var(--text-primary)] motion-reduce:animate-none" />
          ) : expandable ? undefined : (
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-tertiary)]" />
          )
        }
      />
      {expanded && expandable && (
        <div className="mb-1.5 ml-1.5 border-l border-[var(--border-default)] pl-4" data-round-runs>
          {entries.map(({ run, role }) =>
            isActiveRun(run) ? (
              <InlineRunBlock key={run.id} run={run} onChanged={onChanged} tag={tagOf(run, role)} />
            ) : (
              <RunLine key={run.id} run={run} role={role} tag={tagOf(run, role)} text={textOf(run, role)} onTranscript={setTranscript}>
                {below(role)}
              </RunLine>
            ),
          )}
          {/* 运行记录取不到（被清理）时，审计和结论照样能看 */}
          {!hasLeader && audit && <Audit text={audit} />}
          {!hasEvaluation && verdictSummary && !inProgress && <p className="py-1 text-sm text-[var(--text-secondary)]">{verdictSummary}</p>}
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
