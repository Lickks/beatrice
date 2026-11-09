/**
 * 目标详情：顶栏「目标」（点回列表）+ 按状态和身份出现的操作（标记达成 / 重开 / 取消）+「属性」开关。
 * 主栏按人来看时问的顺序排：最终目标（标题、一行状态：在干什么 / 第几轮 / 换路阶梯、说明）→ 需要你（暂停横幅、
 * 没回答的待定决策）→ 达成条件（合着最近一次评估）→ 任务树和合并请求 → 时间线和留言框 →
 * 折叠的「目标约定」（其余三段，管理者可改）和「工作记录」（账本、迭代）。
 * 右栏见 GoalAside。
 * 收到 `goal:*`、`goal_update:created`、`goal_ledger:*`、`goal_iteration:*`、`issue:*` 或 reset 重取；本目标被删回列表。
 */
import { ChevronDown, ChevronRight, Target } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input, Textarea } from '@/components/ui/input';
import { QuotaBar } from '@/components/status/QuotaBar';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

import { decodeTeamError, teamApi } from '../api';
import { LoadFailed } from '../components/LoadStates';
import { useBackLink, type BackLink } from '../components/backLink';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import { revealBottom } from '../components/scrollFollow';
import { PropertyGrid, PropertyLinkRow, PropertyRow } from '../components/PropertyRow';
import { TeamPage } from '../components/TeamPage';
import { goalApi } from '../goals/goalApi';
import { GoalPausedTag, GoalStatusIcon } from '../goals/GoalBits';
import { useGoalErrorText, useGoalRunner } from '../goals/GoalActionBits';
import { MergeProtectionLines, MergeRequests } from '../goals/MergeRequests';
import { DoneConditions, EditGoalSectionsDialog, Fold, GOAL_DONE_WHEN_ID, GoalSectionsView } from '../goals/GoalSections';
import { PauseBanner } from '../goals/PauseBanner';
import {
  buildIssueTree,
  changedFields,
  daysUntil,
  issueProgress,
  type GoalDetail,
  type GoalIssue,
  type GoalIteration,
  type GoalUpdate,
  type IssueNode,
  type LedgerEntry,
  type MilestoneNode,
  goalActions,
  milestoneTree,
  budgetValue,
  type TeamGoal,
  usageTokens,
  validBudget,
} from '../goals/model';
import { useIssueCatalog } from '../issues/catalog';
import { RunCostBars } from '../issues/detail/RunCostBars';
import { RunsDialog } from '../issues/detail/RunsDialog';
import { buildRunTimeline } from '../issues/detail/runTimeline';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import type { TeamRun } from '../issues/types';
import { StatusIcon } from '../issues/icons';
import { DateChip } from '../issues/pickers';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { useStatusLabel } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { goalDetailOptions, goalKeys, goalRunsOptions } from '../query/pageQueries';
import { fmtCost, fmtTokens } from '../usage/model';
import { useTeamMe } from '../useTeamMe';

/** 额度上限：已用 / 上限和进度条（和 Solo 额度同一根 QuotaBar），没设是「不限」；管理者点开就地改，清空就是不限 */
function BudgetProp({ goal, used, canManage, busy, run }: {
  goal: TeamGoal;
  used: number;
  canManage: boolean;
  busy: boolean;
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamGoals');
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const limit = goal.token_budget;
  const pct = limit == null ? 0 : Math.floor((used * 100) / limit);
  const label = limit == null ? t('budget.unlimited') : t('usage.budget', { used: fmtTokens(used), limit: fmtTokens(limit), pct });
  const meter = limit != null && <QuotaBar usedPercent={pct} ariaLabel={label} className="mt-1" />;
  if (!canManage) {
    return (
      <span className="min-w-0 flex-1 py-1.5">
        <span className="block truncate tabular-nums">{label}</span>
        {meter}
      </span>
    );
  }
  const save = async () => {
    if (await run(() => goalApi.patch(goal.id, { token_budget: budgetValue(value) }))) setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setValue(goal.token_budget == null ? '' : String(goal.token_budget));
      }}
    >
      <PopoverTrigger asChild>
        <button type="button" aria-label={t('budget.edit')} className="-mx-1 min-w-0 flex-1 rounded px-1 py-1.5 text-left tabular-nums hover:bg-[var(--surface-hover)]">
          <span className="block truncate">{label}</span>
          {meter}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="z-[10001] w-56 p-2.5">
        <Input value={value} onChange={setValue} size="sm" type="number" min={1} placeholder={t('budget.unlimited')} ariaLabel={t('field.tokenBudget')} />
        <p className="mt-1 text-xs text-[var(--text-tertiary)]">{t('create.budgetHint')}</p>
        <div className="mt-2 flex justify-end">
          <Button variant="primary" size="xs" disabled={busy || !validBudget(value)} onClick={() => void save()}>
            {t('budget.save')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

const NO_RUNS: TeamRun[] = [];
/** 执行记录弹窗带着整套消息渲染，点了才加载 */
const RunTranscriptDialog = lazy(() => import('../issues/detail/ExecutionLog').then((m) => ({ default: m.RunTranscriptDialog })));

/** 正文里「达成条件」「任务」两节的锚点，右栏「进度」点了滚过去 */
const GOAL_ISSUES_ID = 'goal-issues';

/**
 * 右栏（和任务、数字员工、Skill 的右栏同一套分区 + 属性行）：属性（负责人、提出人、截止日期和还剩几天）、
 * 进度（达成条件满足几条、任务完成几个，点了滚到正文那一节）、额度与用量（额度上限可改、已用、预计用完；下面是和任务执行日志
 * 同款的每次运行迷你 token 柱，点开「运行记录」弹窗，「累计」里画额度上限虚线；最后一行运行次数 · 费用 · 近 24 小时）。
 */
function GoalAside({ spaceId, goal, canManage, busy, run }: {
  spaceId: string;
  goal: GoalDetail;
  canManage: boolean;
  busy: boolean;
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamGoals');
  const [open, setOpen] = useState({ props: true, progress: true, usage: true });
  const toggle = (k: keyof typeof open) => setOpen((o) => ({ ...o, [k]: !o[k] }));
  const scrollTo = (id: string) => document.getElementById(id)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  const dim = (text: ReactNode) => <span className="text-[var(--text-secondary)]">{text}</span>;

  const days = goal.due_date && goal.status === 'running' ? daysUntil(goal.due_date) : null;
  const items = goal.evaluation?.items ?? [];
  const lines = goal.done_when.split('\n').filter((l) => l.trim()).length;
  const issues = issueProgress(goal.issues);
  const usage = goal.usage;
  const tokens = usageTokens(usage);
  const ran = (usage?.run_count ?? 0) > 0;
  const runs = useQuery(goalRunsOptions(spaceId, goal.id), teamQueryClient).data ?? NO_RUNS;
  const timeline = useMemo(() => buildRunTimeline(runs, Date.now()), [runs]);
  const [runsOpen, setRunsOpen] = useState(false);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);

  return (
    <div className="flex flex-col gap-3 py-3 pl-3">
      <section aria-label={t('detail.properties')}>
        <SidebarSectionHeader title={t('detail.properties')} open={open.props} onToggle={() => toggle('props')} />
        {open.props && (
          <PropertyGrid aligned>
            <PropertyRow label={t('field.owner')}>
              <span className="flex min-w-0 items-center gap-1.5">
                <ActorAvatar name={goal.owner_name} type={goal.owner_type} id={goal.owner_id} hoverCard />
                <span className="truncate">{goal.owner_name}</span>
              </span>
            </PropertyRow>
            <PropertyRow label={t('field.proposer')}>
              <span className="flex min-w-0 items-center gap-1.5">
                <ActorAvatar name={goal.proposer_name} type="member" id={goal.proposer_id} />
                <span className="truncate">{goal.proposer_name}</span>
              </span>
            </PropertyRow>
            <PropertyRow label={t('field.dueDate')}>
              <span className="flex min-w-0 items-center gap-1.5">
                {canManage ? (
                  <DateChip label={t('field.dueDate')} value={goal.due_date} onChange={(due_date) => void run(() => goalApi.patch(goal.id, { due_date }))} />
                ) : (
                  goal.due_date ?? dim('—')
                )}
                {days !== null &&
                  (days < 0 ? (
                    <span className="whitespace-nowrap text-[var(--error-fg)]">{t('detail.overdue', { count: -days })}</span>
                  ) : (
                    dim(<span className="whitespace-nowrap">{days === 0 ? t('detail.dueToday') : t('detail.dueIn', { count: days })}</span>)
                  ))}
              </span>
            </PropertyRow>
          </PropertyGrid>
        )}
      </section>

      <section aria-label={t('detail.progress')}>
        <SidebarSectionHeader title={t('detail.progress')} open={open.progress} onToggle={() => toggle('progress')} />
        {open.progress && (
          <PropertyGrid aligned>
            <PropertyLinkRow label={t('section.done_when')} onClick={() => scrollTo(GOAL_DONE_WHEN_ID)}>
              {items.length
                ? t('evaluation.progress', { met: items.filter((i) => i.met).length, total: items.length })
                : (
                    <>
                      {t('detail.conditionCount', { count: lines })}
                      {dim(`· ${t('evaluation.notEvaluated')}`)}
                    </>
                  )}
            </PropertyLinkRow>
            <PropertyLinkRow label={t('detail.issues')} onClick={() => scrollTo(GOAL_ISSUES_ID)}>
              {issues.total ? <span className="tabular-nums">{t('detail.issueProgress', issues)}</span> : dim(t('detail.none'))}
            </PropertyLinkRow>
          </PropertyGrid>
        )}
      </section>

      <section aria-label={t('detail.budgetUsage')}>
        <SidebarSectionHeader title={t('detail.budgetUsage')} open={open.usage} onToggle={() => toggle('usage')} />
        {open.usage && (
          <>
            <PropertyGrid aligned>
              <PropertyRow label={t('detail.budget')}>
                <BudgetProp goal={goal} used={usage?.budget?.used ?? tokens} canManage={canManage} busy={busy} run={run} />
              </PropertyRow>
              {!ran ? (
                <PropertyRow label={t('detail.usage')}>{dim(t('detail.noUsage'))}</PropertyRow>
              ) : (
                // 设了上限时上一行已经写了已用多少
                goal.token_budget == null && (
                  <PropertyRow label={t('detail.used')}>
                    <span className="tabular-nums">{t('detail.usageTokens', { tokens: fmtTokens(tokens) })}</span>
                  </PropertyRow>
                )
              )}
              {usage?.projected_exhaust_at && (
                <PropertyRow label={t('detail.exhaust')}>
                  <span className="truncate">{fmtTime(usage.projected_exhaust_at)}</span>
                </PropertyRow>
              )}
            </PropertyGrid>
            <div className="-ml-1 pl-2">
              <RunCostBars timeline={timeline} onOpen={() => setRunsOpen(true)} />
            </div>
            {ran && (
              <p className="mt-0.5 pl-2 text-xs tabular-nums text-[var(--text-secondary)]" data-goal-usage-summary>
                {[
                  t('detail.usageSummary', { runs: usage?.run_count ?? 0, cost: fmtCost(usage?.cost_usd ?? 0) }),
                  (usage?.burn_per_day ?? 0) > 0 && `${t('detail.burn')} ${fmtTokens(usage?.burn_per_day ?? 0)}`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
          </>
        )}
      </section>
      <RunsDialog
        open={runsOpen}
        runs={runs}
        unpriced={usage?.unpriced_models ?? []}
        budget={goal.token_budget}
        onClose={() => setRunsOpen(false)}
        onTranscript={setTranscript}
      />
      {transcript && (
        <Suspense fallback={null}>
          <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
        </Suspense>
      )}
    </div>
  );
}

function Section({ id, title, extra, children }: { id?: string; title: string; extra?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-label={title} className="mt-6 scroll-mt-4">
      <header className="mb-2 flex items-center gap-2">
        <h2 className="text-sm font-medium">{title}</h2>
        {extra}
      </header>
      {children}
    </section>
  );
}

const fmtTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—');

/** 标题下一行：状态、暂停、现在在干什么（时间用 fmtTime）、第几轮、换路阶梯 */
function StatusLine({ goal }: { goal: GoalDetail }) {
  const { t } = useTranslation('teamGoals');
  const wait = goal.paused ? null : goal.wait;
  let text = '';
  if (wait?.kind === 'backoff' || wait?.kind === 'quota') text = t(`wait.${wait.kind}`, { time: fmtTime(wait.until) });
  else if (wait?.kind === 'iterating') text = t('wait.iterating', { n: wait.iteration });
  else if (wait?.kind === 'work') text = t('wait.work', { n: wait.iteration, runs: wait.runs });
  else if (wait?.kind === 'evaluating') text = t('wait.evaluating', { n: wait.iteration });
  else if (wait) text = t(`wait.${wait.kind}`);
  // 「在干什么」里已经带轮次的就不再单写
  const latest = wait && 'iteration' in wait ? null : goal.iterations[0];
  const parts: ReactNode[] = [
    <span key="status" className="flex items-center gap-1">
      <GoalStatusIcon status={goal.status} />
      {t(`status.${goal.status}`)}
    </span>,
    goal.paused && <GoalPausedTag key="paused" />,
    text && <span key="wait">{text}</span>,
    latest && <span key="round">{t('iteration.seq', { n: latest.seq })}</span>,
    goal.ladder_level > 0 && (
      <span key="ladder" className="rounded-full bg-[var(--surface-hover)] px-1.5 py-0.5 font-medium">{t(`ladder.${goal.ladder_level}`)}</span>
    ),
  ].filter(Boolean);
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 pl-7 text-xs text-[var(--text-secondary)]" data-testid="goal-wait">
      {parts.map((part, i) => (
        <span key={i} className="contents">
          {i > 0 && <span aria-hidden>·</span>}
          {part}
        </span>
      ))}
    </p>
  );
}

/**
 * 嵌在别处（收件箱）时：`extraActions` 追加到头部右侧；`back` 在面包屑最前放一个返回（窄窗口回到通知列表）。
 */
export function GoalDetailPage({ extraActions, back }: { extraActions?: ReactNode; back?: BackLink } = {}) {
  const spaceId = useTeamSpaceId();
  return (
    <GoalDetailView spaceId={spaceId} extraActions={extraActions} back={back} />
  );
}

function GoalDetailView({ spaceId, extraActions, back }: { spaceId: string; extraActions?: ReactNode; back?: BackLink }) {
  const { t } = useTranslation('teamGoals');
  const goalId = useParams<{ goalId: string }>().goalId ?? '';
  const navigate = useNavigate();
  const confirm = useOptionalConfirmDialog();
  const catalog = useIssueCatalog();
  const me = useTeamMe();
  const query = useQuery(goalDetailOptions(spaceId, goalId), teamQueryClient);
  const goal: GoalDetail | null = query.data ?? null;
  const failure = goal === null && query.isError ? decodeTeamError(query.error) : null;
  /** 只有 404 / 403 才是「不存在」；断网 / 服务端出错给「重试」 */
  const missing = failure?.status === 404 || failure?.status === 403;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [comment, setComment] = useState('');
  const [reopenNote, setReopenNote] = useState('');
  const [editing, setEditing] = useState(false);
  const commentRef = useRef<HTMLDivElement>(null);
  const backLink = useBackLink(back);
  const errorText = useGoalErrorText();

  /** 改完让这个目标的详情和列表一起重取 */
  const load = useCallback(() => teamQueryClient.invalidateQueries({ queryKey: goalKeys.all(spaceId) }), [spaceId]);
  // 正看着的目标被删了：事件让详情重取得到 404（旧数据还留着），回目标列表；一开始就取不到则显示「不存在」
  const deleted = goal !== null && query.isError && decodeTeamError(query.error).status === 404;
  useEffect(() => {
    if (deleted) navigate(teamPath(spaceId, 'goals'));
  }, [deleted, navigate, spaceId]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      setError('');
      await load();
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const act = (path: string, body?: unknown) => run(() => teamApi.post(`/team/v1/goals/${goalId}/${path}`, body));

  const crumb = (
    <TeamBreadcrumb
      back={backLink}
      segments={[{ label: t('page.title'), to: teamPath(spaceId, 'goals') }]}
      leaf={goal && <span className="truncate" title={goal.title}>{goal.title}</span>}
    />
  );
  if (missing) {
    return (
      <TeamPage title={crumb}>
        <p className="p-6 text-sm text-[var(--text-secondary)]">{t('detail.notFound')}</p>
      </TeamPage>
    );
  }
  if (failure) {
    return (
      <TeamPage title={crumb}>
        <LoadFailed message={failure.message} onRetry={() => void query.refetch()} />
      </TeamPage>
    );
  }
  if (!goal) return <TeamPage title={crumb} />;

  const can = goalActions(goal, me?.id, catalog.me?.role);
  const cancel = async () => {
    const ok = confirm
      ? await confirm.confirm({
          title: t('action.cancelTitle', { name: goal.title }),
          description: t('action.cancelHint'),
          confirmText: t('action.cancelGoal'),
          confirmVariant: 'destructive',
        })
      : true;
    if (ok) await act('cancel');
  };

  const actions = (
    <>
      {can.reopen && (
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="secondary" size="sm" compact disabled={busy}>
              {t('action.reopen')}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="z-[10001] w-80 p-3">
            <Textarea value={reopenNote} onChange={setReopenNote} rows={3} aria-label={t('action.reopenNote')} placeholder={t('action.reopenNote')} />
            <div className="mt-2 flex justify-end">
              <Button
                variant="primary"
                size="xs"
                disabled={busy}
                onClick={() => void act('reopen', reopenNote.trim() ? { content: reopenNote.trim() } : {}).then((ok) => ok && setReopenNote(''))}
              >
                {t('action.reopen')}
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      )}
      {can.achieve && (
        <Button variant="secondary" size="sm" compact disabled={busy} onClick={() => void act('achieve')}>
          {t('action.achieve')}
        </Button>
      )}
      {can.cancel && (
        <Button variant="secondary" tone="quiet" size="sm" compact disabled={busy} onClick={() => void cancel()}>
          {t('action.cancelGoal')}
        </Button>
      )}
      {extraActions}
    </>
  );

  const aside = <GoalAside spaceId={spaceId} goal={goal} canManage={can.manage} busy={busy} run={run} />;
  // 交人拍板的那条决策就是暂停横幅里的决策包，不再列一遍
  const openDecisions = goal.ledger.decisions.filter((d) => d.status === 'open' && !d.answered_at && d.id !== goal.pause_detail?.decision_id);

  return (
    <TeamPage title={crumb} actions={actions} aside={aside}>
      <div className="mx-auto max-w-4xl px-6 pb-10 pt-4">
        {error && <p className="mb-2 text-sm text-[var(--error-fg)]">{error}</p>}

        <div className="flex items-start gap-2">
          <Target size={20} className="mt-1 shrink-0 text-[var(--text-tertiary)]" />
          <h1 className="min-w-0 flex-1 text-xl font-semibold leading-snug">{goal.title}</h1>
        </div>
        <StatusLine goal={goal} />
        {goal.description && (
          <div className="mt-3 pl-7 text-sm">
            <MarkdownRenderer content={goal.description} workingDir="" />
          </div>
        )}

        <PauseBanner goal={goal} spaceId={spaceId} canResume={can.resume} />
        {openDecisions.length > 0 && <OpenDecisions entries={openDecisions} spaceId={spaceId} canAnswer={can.answer} />}

        <DoneConditions goal={goal} evaluation={goal.evaluation} />

        <Section id={GOAL_ISSUES_ID} title={t('detail.issues')} extra={<span className="text-xs text-[var(--text-tertiary)]">{goal.issues.length}</span>}>
          {goal.issues.length ? (
            <ul className="overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]" aria-label={t('detail.issues')}>
              {buildIssueTree(goal.issues).map((node) => (
                <IssueTreeRow key={node.issue.id} node={node} depth={0} onOpen={(id) => navigate(teamPath(spaceId, `issues/${id}`))} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-[var(--text-secondary)]">{t('detail.noIssues')}</p>
          )}
          {goal.merge_requests.length > 0 && (
            <section aria-label={t('merge.title')} className="mt-3">
              <h3 className="mb-1 text-xs font-medium text-[var(--text-secondary)]">
                {t('merge.title')} <span className="text-[var(--text-tertiary)]">{goal.merge_requests.length}</span>
              </h3>
              <MergeRequests items={goal.merge_requests} />
              <MergeProtectionLines goalId={goal.id} spaceId={spaceId} />
            </section>
          )}
        </Section>

        <Section title={t('timeline.title')}>
          <ol className="space-y-3" aria-label={t('timeline.title')}>
            {goal.updates.map((u) => <UpdateItem key={u.id} update={u} />)}
          </ol>
          <div ref={commentRef} className="mt-4">
            <Textarea value={comment} onChange={setComment} rows={3} aria-label={t('timeline.comment')} placeholder={t('timeline.commentPlaceholder')} />
            <div className="mt-2 flex items-center justify-end gap-2">
              <Button
                variant="primary"
                size="sm"
                compact
                disabled={busy || !comment.trim()}
                onClick={() =>
                  void act('comments', { content: comment.trim() }).then((ok) => {
                    if (!ok) return;
                    setComment('');
                    revealBottom(() => commentRef.current);
                  })
                }
              >
                {t('timeline.send')}
              </Button>
            </div>
          </div>
        </Section>

        <div className="mt-8 border-t border-[var(--border-default)]">
          <GoalSectionsView goal={goal} canManage={can.manage} onEdit={() => setEditing(true)} />
          <WorkRecord goal={goal} spaceId={spaceId} canAnswer={can.answer} />
        </div>
        <EditGoalSectionsDialog goal={goal} open={editing} onOpenChange={setEditing} onSaved={() => void load()} />
      </div>
    </TeamPage>
  );
}

function LedgerGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mb-3 last:mb-0">
      <h3 className="mb-1 text-xs font-medium text-[var(--text-secondary)]">{title}</h3>
      <ul className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
        {children}
      </ul>
    </div>
  );
}

function MilestoneRows({ nodes, depth = 0 }: { nodes: MilestoneNode[]; depth?: number }) {
  const { t } = useTranslation('teamGoals');
  return (
    <>
      {nodes.map((node) => (
        <li key={node.entry.id}>
          <div className="flex items-center gap-2 py-1.5 pr-3" style={{ paddingLeft: 12 + depth * 18 }}>
            <span className="shrink-0 rounded-full bg-[var(--surface-hover)] px-1.5 py-0.5 text-xs text-[var(--text-secondary)]">
              {t(`milestone.${node.entry.status}`)}
            </span>
            <span className="min-w-0 flex-1 truncate text-sm">{node.entry.title}</span>
          </div>
          {node.entry.detail && <p className="whitespace-pre-wrap break-words pb-1.5 pr-3 text-xs text-[var(--text-secondary)]" style={{ paddingLeft: 32 + depth * 18 }}>{node.entry.detail}</p>}
          {node.children.length > 0 && (
            <ul className="divide-y divide-[var(--border-default)]">
              <MilestoneRows nodes={node.children} depth={depth + 1} />
            </ul>
          )}
        </li>
      ))}
    </>
  );
}

function AttemptRow({ entry }: { entry: LedgerEntry }) {
  const { t } = useTranslation('teamGoals');
  const [open, setOpen] = useState(false);
  return (
    <li className="px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 text-sm">
        <span className="shrink-0 rounded-full bg-[var(--surface-hover)] px-1.5 py-0.5 text-xs text-[var(--text-secondary)]">
          {t(`attempt.${entry.status}`)}
        </span>
        <span className="min-w-0 flex-1 font-medium">{entry.title}</span>
      </div>
      {entry.detail && (
        <>
          <button type="button" className="mt-1 flex items-center gap-0.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            {t('ledger.detail')}
          </button>
          {open && <p className="mt-1 whitespace-pre-wrap break-words text-xs text-[var(--text-secondary)]">{entry.detail}</p>}
        </>
      )}
    </li>
  );
}

function DecisionRow({ entry, canAnswer, onAnswer }: { entry: LedgerEntry; canAnswer: boolean; onAnswer: (id: string, text: string) => Promise<boolean> }) {
  const { t } = useTranslation('teamGoals');
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const answered = !!entry.answered_at;
  const more = !!entry.detail || entry.options.length > 0;
  return (
    <li className="px-3 py-2">
      <p className="text-sm font-medium">{entry.title}</p>
      {entry.default && <p className="mt-0.5 text-xs text-[var(--text-tertiary)]">{t('ledger.default', { value: entry.default })}</p>}
      {more && (
        <button type="button" className="mt-1 flex items-center gap-0.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          {t('ledger.detail')}
        </button>
      )}
      {open && entry.detail && <p className="mt-1 whitespace-pre-wrap break-words text-xs text-[var(--text-secondary)]">{entry.detail}</p>}
      {open && entry.options.length > 0 && (
        <ul className="mt-1 list-disc pl-5 text-xs text-[var(--text-secondary)]">
          {entry.options.map((o) => (
            <li key={o}>{o}</li>
          ))}
        </ul>
      )}
      {answered ? (
        <p className="mt-1 text-xs text-[var(--text-secondary)]">{t('ledger.answered', { value: entry.answer })}</p>
      ) : entry.status === 'open' && canAnswer ? (
        <div className="mt-1.5 flex items-center gap-2">
          <Input value={text} onChange={setText} size="sm" className="min-w-0 flex-1" ariaLabel={t('ledger.answer')} placeholder={t('ledger.answer')} />
          <Button variant="primary" size="xs" disabled={!text.trim()} onClick={() => void onAnswer(entry.id, text.trim()).then((ok) => ok && setText(''))}>
            {t('ledger.answer')}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

/** 需要你：还没回答的待定决策。员工先按默认往下做，不阻塞；回答了就挪进工作记录。 */
function OpenDecisions({ entries, spaceId, canAnswer }: { entries: LedgerEntry[]; spaceId: string; canAnswer: boolean }) {
  const { t } = useTranslation('teamGoals');
  const { error, run } = useGoalRunner(spaceId);
  return (
    <section aria-label={t('ledger.decisions')} className="mt-4 overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
      <header className="px-3 pt-2.5 text-xs text-[var(--text-secondary)]">{t('need.decisions', { n: entries.length })}</header>
      {error && <p className="px-3 pt-1 text-sm text-[var(--error-fg)]">{error}</p>}
      <ul className="divide-y divide-[var(--border-default)]">
        {entries.map((entry) => (
          <DecisionRow key={entry.id} entry={entry} canAnswer={canAnswer} onAnswer={(id, text) => run(() => goalApi.answer(id, text))} />
        ))}
      </ul>
    </section>
  );
}

/** 工作记录：账本（里程碑、尝试、已知事实、回答过的决策）和迭代，默认折叠，摘要写各有几条、共几轮。 */
function WorkRecord({ goal, spaceId, canAnswer }: { goal: GoalDetail; spaceId: string; canAnswer: boolean }) {
  const { t } = useTranslation('teamGoals');
  const { error, run } = useGoalRunner(spaceId);
  const l = goal.ledger;
  const decisions = l.decisions.filter((d) => d.status !== 'open' || !!d.answered_at);
  const groups = [
    ['milestones', l.milestones.length],
    ['attempts', l.attempts.length],
    ['facts', l.facts.length],
    ['decisions', decisions.length],
  ] as const;
  const latest = goal.iterations[0];
  const summary = [
    ...groups.filter(([, n]) => n > 0).map(([key, n]) => `${t(`ledger.${key}`)} ${n}`),
    ...(latest ? [t('work.rounds', { n: latest.seq })] : []),
  ];
  if (!summary.length) return null;
  return (
    <Fold title={t('work.title')} summary={summary.join(' · ')}>
      {error && <p className="mb-2 text-sm text-[var(--error-fg)]">{error}</p>}
      {l.milestones.length > 0 && (
        <LedgerGroup title={t('ledger.milestones')}>
          <MilestoneRows nodes={milestoneTree(l.milestones)} />
        </LedgerGroup>
      )}
      {l.attempts.length > 0 && (
        <LedgerGroup title={t('ledger.attempts')}>
          {l.attempts.map((entry) => <AttemptRow key={entry.id} entry={entry} />)}
        </LedgerGroup>
      )}
      {l.facts.length > 0 && (
        <LedgerGroup title={t('ledger.facts')}>
          {l.facts.map((entry) => (
            <li key={entry.id} className="px-3 py-2">
              <p className="text-sm font-medium">{entry.title}</p>
              {entry.detail && <p className="mt-0.5 whitespace-pre-wrap break-words text-xs text-[var(--text-secondary)]">{entry.detail}</p>}
            </li>
          ))}
        </LedgerGroup>
      )}
      {decisions.length > 0 && (
        <LedgerGroup title={t('ledger.decisions')}>
          {decisions.map((entry) => (
            <DecisionRow key={entry.id} entry={entry} canAnswer={canAnswer} onAnswer={(id, text) => run(() => goalApi.answer(id, text))} />
          ))}
        </LedgerGroup>
      )}
      <Iterations items={goal.iterations} />
    </Fold>
  );
}

function IterationRow({ iteration: it }: { iteration: GoalIteration }) {
  const { t } = useTranslation('teamGoals');
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 text-xs">
      <span className="text-sm font-medium">{t('iteration.seq', { n: it.seq })}</span>
      <span className="text-[var(--text-secondary)]">{t(`iteration.role.${it.role}`)}</span>
      {it.verdict ? (
        <span className="text-[var(--text-secondary)]">
          {t(`evaluation.verdict.${it.verdict.verdict}`)}
          {it.total ? ` · ${it.passed ?? 0} / ${it.total}` : ''}
        </span>
      ) : it.submission ? (
        <span className="text-[var(--text-secondary)]">{t('iteration.submitted')}</span>
      ) : null}
      {it.phase === 'abandoned' ? (
        <span className="text-[var(--error-fg)]">{t('iteration.abandoned')}</span>
      ) : it.progress === true ? (
        <span className="text-[var(--diff-add-fg)]">{t('iteration.progress')}</span>
      ) : it.progress === false ? (
        <span className="text-[var(--text-tertiary)]">{t('iteration.noProgress')}</span>
      ) : null}
      <span className="tabular-nums text-[var(--text-tertiary)]">{fmtTokens(it.tokens)}</span>
      <span className="text-[var(--text-tertiary)]">{fmtTime(it.started_at)}</span>
    </li>
  );
}

function Iterations({ items }: { items: GoalIteration[] }) {
  const { t } = useTranslation('teamGoals');
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const shown = all ? items : items.slice(0, 5);
  return (
    <section aria-label={t('iteration.title')} className="mb-3 last:mb-0">
      <h3 className="mb-1 text-xs font-medium text-[var(--text-secondary)]">{t('iteration.title')}</h3>
      <ul className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
        {shown.map((it) => <IterationRow key={it.id} iteration={it} />)}
      </ul>
      {items.length > 5 && (
        <Button variant="secondary" tone="quiet" size="xxs" compact className="mt-1.5" onClick={() => setAll((v) => !v)}>
          {all ? t('iteration.less') : t('iteration.more')}
        </Button>
      )}
    </section>
  );
}

function IssueTreeRow({ node, depth, onOpen }: { node: IssueNode; depth: number; onOpen: (id: string) => void }) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  const i: GoalIssue = node.issue;
  const statusLabel = useStatusLabel();
  const status = catalog.status(i.status);
  const creator = i.creator_name || catalog.actorName(i.creator_type, i.creator_id);
  const assignee = i.assignee_type ? i.assignee_name || catalog.actorName(i.assignee_type, i.assignee_id) : '';
  return (
    <>
      <li className="border-b border-[var(--border-default)] last:border-b-0">
        <button
          type="button"
          className="flex w-full items-center gap-2 py-1.5 pr-3 text-left text-sm hover:bg-[var(--surface-hover)]"
          style={{ paddingLeft: 12 + depth * 20 }}
          onClick={() => onOpen(i.id)}
          data-issue-id={i.id}
        >
          <StatusIcon status={status} category={i.status_category} />
          <span className="shrink-0 text-xs tabular-nums text-[var(--text-secondary)]">{i.identifier}</span>
          <span className="min-w-0 flex-1 truncate">{i.title}</span>
          <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{statusLabel(status, i.status) || i.status_name}</span>
          <span className="hidden w-32 shrink-0 truncate text-xs text-[var(--text-secondary)] md:block" title={t('tree.createdBy', { name: creator })}>
            {t('tree.createdBy', { name: creator || '—' })}
          </span>
          <span className="flex w-32 shrink-0 items-center gap-1 truncate text-xs text-[var(--text-secondary)]" title={t('tree.assignee')}>
            {assignee ? (
              <>
                <ActorAvatar name={assignee} type={i.assignee_type} id={i.assignee_id} hoverCard />
                <span className="truncate">{assignee}</span>
              </>
            ) : (
              <span className="text-[var(--text-tertiary)]">{t('tree.unassigned')}</span>
            )}
          </span>
        </button>
      </li>
      {node.children.map((c) => (
        <IssueTreeRow key={c.issue.id} node={c} depth={depth + 1} onOpen={onOpen} />
      ))}
    </>
  );
}

function UpdateItem({ update: u }: { update: GoalUpdate }) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  const author = u.author_name || catalog.actorName(u.author_type, u.author_id) || t('timeline.system');
  const when = <span className="text-xs text-[var(--text-tertiary)]">{fmtTime(u.created_at)}</span>;
  if (u.kind === 'system') {
    const fields = u.event === 'goal_changed' ? changedFields(u.content) : null;
    return (
      <li className="flex items-center gap-2 text-13 text-[var(--text-secondary)]" data-update-kind="system">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text-tertiary)]" aria-hidden />
        <span className="min-w-0 flex-1">
          {t(`event.${u.event}`, { defaultValue: u.event })}
          {fields
            ? ` · ${fields.map((k) => t(`changedField.${k}`, { defaultValue: k })).join(t('changedFieldSep'))}`
            : u.content && ` · ${u.content}`}
        </span>
        {when}
      </li>
    );
  }
  return (
    <li data-update-kind="comment">
      <div className="mb-1.5 flex items-center gap-2 text-sm">
        <ActorAvatar name={author} type={u.author_type} id={u.author_id} hoverCard />
        <span className="font-medium">{author}</span>
        <span className="text-xs text-[var(--text-secondary)]">{t('timeline.commented')}</span>
        <span className="flex-1" />
        {when}
      </div>
      <div className="pl-6 text-sm">
        <MarkdownRenderer content={u.content} workingDir="" />
      </div>
    </li>
  );
}
