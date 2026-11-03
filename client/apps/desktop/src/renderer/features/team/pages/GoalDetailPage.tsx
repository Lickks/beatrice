/**
 * 目标详情：顶栏「目标」（点回列表）+ 按状态和身份出现的操作（确认计划 / 确认达成 / 退回 / 取消 / 解除停滞）+「属性」开关。
 * 主栏：暂停横幅（原因、继续、回答员工提问）→ 停滞警示 → 标题与描述 → 规划中时负责人起草的计划和「确认计划」→
 * 完成条件（关键结果卡片 + 检查清单）→ 委托单（范围、约束、停止条件、版本）→ 合并请求 → 任务树 → 子目标 → 进展时间线和留言框。
 * 右栏：属性（状态、负责人、提出人、截止、上级目标、复盘、停滞阈值、自主程度）和已花额度。
 * 收到 `goal:*`、`goal_update:created`、`goal_kr:changed`、`goal_check:updated`、`issue:*` 或 reset 重取；本目标被删回列表。
 */
import { AlertTriangle, CheckCircle2, ChevronLeft, ChevronRight, Target } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Textarea } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { LoadFailed } from '../components/LoadStates';
import { useBackLink, type BackLink } from '../components/backLink';
import { revealBottom } from '../components/scrollFollow';
import { TeamPage } from '../components/TeamPage';
import { ContractCard, useContractFieldList } from '../goals/ContractCard';
import { CreateGoalDialog } from '../goals/CreateGoalDialog';
import { DoneConditions } from '../goals/DoneConditions';
import { GoalStalledTag, GoalStatusIcon, Sparkline } from '../goals/GoalBits';
import { useGoalErrorText } from '../goals/GoalActionBits';
import { MergeRequests } from '../goals/MergeRequests';
import { PauseBanner } from '../goals/PauseBanner';
import {
  buildIssueTree,
  COMPARATOR_SIGN,
  fmtValue,
  type GoalDetail,
  type GoalIssue,
  type GoalKeyResult,
  type GoalUpdate,
  autonomyOf,
  type IssueNode,
  GOAL_STATUS_LOOK,
  goalActions,
  goalProgress,
  krSeries,
  type KrChange,
  parseContractUpdate,
  usageTokens,
} from '../goals/model';
import { IssueCatalogProvider, useIssueCatalog } from '../issues/catalog';
import { StatusIcon } from '../issues/icons';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { useStatusLabel } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { goalDetailOptions, goalKeys } from '../query/pageQueries';
import { PropRow } from '../projects/controls';
import { fmtCost, fmtTokens } from '../usage/model';
import { useTeamMe } from '../useTeamMe';

/** 和项目详情右栏同款的不透明卡片 */
function Card({ title, children, className }: { title?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] p-3.5', className)}>
      {title && <h3 className="mb-2 text-xs font-medium text-[var(--text-secondary)]">{title}</h3>}
      {children}
    </section>
  );
}

function Section({ title, extra, children }: { title: string; extra?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="mt-6">
      <header className="mb-2 flex items-center gap-2">
        <h2 className="text-sm font-medium">{title}</h2>
        {extra}
      </header>
      {children}
    </section>
  );
}

const fmtTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—');

/**
 * 嵌在别处（收件箱）时：`extraActions` 追加到头部右侧；`back` 在面包屑最前放一个返回（窄窗口回到通知列表）。
 */
export function GoalDetailPage({ extraActions, back }: { extraActions?: ReactNode; back?: BackLink } = {}) {
  const spaceId = useTeamSpaceId();
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <GoalDetailView spaceId={spaceId} extraActions={extraActions} back={back} />
    </IssueCatalogProvider>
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
  const [creatingSub, setCreatingSub] = useState(false);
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

  const act = async (path: string, body?: unknown) => {
    setBusy(true);
    try {
      await teamApi.post(`/team/v1/goals/${goalId}/${path}`, body);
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

  const crumb = (
    <span className="flex min-w-0 items-center gap-1.5" style={WINDOW_NO_DRAG_STYLE}>
      {backLink && (
        <>
          <button
            type="button"
            className="-ml-1 flex shrink-0 items-center gap-0.5 rounded-md px-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            onClick={backLink.onClick}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            {backLink.label}
          </button>
          <span className="text-[var(--text-tertiary)]">›</span>
        </>
      )}
      <button
        type="button"
        className="shrink-0 rounded px-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        onClick={() => navigate(teamPath(spaceId, 'goals'))}
      >
        {t('page.title')}
      </button>
    </span>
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
  const { met, total } = goalProgress(goal);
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
  const focusComment = () => {
    commentRef.current?.scrollIntoView({ block: 'center' });
    commentRef.current?.querySelector('textarea')?.focus();
  };

  const actions = (
    <>
      {can.unstall && (
        <Button variant="secondary" size="sm" compact disabled={busy} onClick={() => void act('unstall')}>
          {t('action.unstall')}
        </Button>
      )}
      {can.confirmPlan && (
        <Button variant="cta" size="sm" compact disabled={busy} onClick={() => void act('confirm-plan')}>
          {t('action.confirmPlan')}
        </Button>
      )}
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
        <Button variant={goal.status === 'in_review' ? 'cta' : 'secondary'} size="sm" compact disabled={busy} onClick={() => void act('achieve')}>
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

  const usage = goal.usage;
  const tokens = usageTokens(usage);
  const parent = goal.parent_id ? { id: goal.parent_id } : null;
  const aside = (
    <div className="space-y-3 p-3">
      <Card title={t('detail.properties')}>
        <PropRow label={t('field.status')}>
          <span className="flex items-center gap-1.5">
            <GoalStatusIcon status={goal.status} />
            {t(`status.${goal.status}`)}
          </span>
        </PropRow>
        <PropRow label={t('field.owner')}>
          <span className="flex min-w-0 items-center gap-1.5">
            <ActorAvatar name={goal.owner_name} type={goal.owner_type} id={goal.owner_id} hoverCard />
            <span className="truncate">{goal.owner_name}</span>
          </span>
        </PropRow>
        <PropRow label={t('field.proposer')}>
          <span className="flex min-w-0 items-center gap-1.5">
            <ActorAvatar name={goal.proposer_name} type="member" />
            <span className="truncate">{goal.proposer_name}</span>
          </span>
        </PropRow>
        <PropRow label={t('field.dueDate')}>{goal.due_date ?? <span className="text-[var(--text-tertiary)]">—</span>}</PropRow>
        {parent && (
          <PropRow label={t('field.parent')}>
            <button type="button" className="truncate text-left hover:underline" onClick={() => navigate(teamPath(spaceId, `goals/${parent.id}`))}>
              {t('detail.openParent')}
            </button>
          </PropRow>
        )}
        <PropRow label={t('field.reviewInterval')}>{t(`interval.${goal.review_interval_seconds ?? 'off'}`, { defaultValue: `${goal.review_interval_seconds}s` })}</PropRow>
        {goal.review_interval_seconds != null && goal.next_review_at && <PropRow label={t('field.nextReview')}>{fmtTime(goal.next_review_at)}</PropRow>}
        <PropRow label={t('field.stallThreshold')}>{t('detail.stallCount', { n: goal.unchanged_reviews, threshold: goal.stall_threshold })}</PropRow>
        <PropRow label={t('field.autonomy')}>{t(`autonomy.${autonomyOf(goal)}`)}</PropRow>
      </Card>
      <Card title={t('detail.usage')}>
        {usage && (usage.run_count ?? 0) > 0 ? (
          <>
            <div className="text-lg font-medium tabular-nums">{fmtCost(usage.cost_usd ?? 0)}</div>
            <div className="text-xs text-[var(--text-tertiary)]">{t('detail.usageSummary', { runs: usage.run_count ?? 0, tokens: fmtTokens(tokens) })}</div>
          </>
        ) : (
          <p className="text-sm text-[var(--text-secondary)]">{t('detail.noUsage')}</p>
        )}
        <p className="mt-1 text-xs text-[var(--text-tertiary)]">{t('detail.usageHint')}</p>
      </Card>
    </div>
  );

  return (
    <TeamPage title={crumb} actions={actions} aside={aside}>
      <div className="mx-auto max-w-4xl px-6 pb-10 pt-4">
        <PauseBanner goal={goal} spaceId={spaceId} canResume={can.resume} />
        {goal.stalled && (
          <div role="alert" className="mb-4 rounded-xl border border-[var(--error-fg)]/30 bg-[var(--error-bg)] px-4 py-3" data-testid="goal-stalled-banner">
            <div className="flex items-center gap-2 text-sm font-medium text-[var(--error-fg)]">
              <AlertTriangle size={15} aria-hidden />
              {t('stalled.title', { n: goal.unchanged_reviews || goal.stall_threshold })}
            </div>
            <p className="mt-1 text-13 text-[var(--text-primary)]">{t('stalled.body')}</p>
            <div className="mt-2 flex gap-2">
              <Button variant="secondary" size="xs" onClick={focusComment}>
                {t('stalled.comment')}
              </Button>
              {can.unstall && (
                <Button variant="primary" size="xs" disabled={busy} onClick={() => void act('unstall')}>
                  {t('action.unstall')}
                </Button>
              )}
            </div>
          </div>
        )}
        {error && <p className="mb-2 text-sm text-[var(--error-fg)]">{error}</p>}

        <div className="flex items-start gap-2">
          <Target size={20} className="mt-1 shrink-0 text-[var(--text-tertiary)]" />
          <h1 className="min-w-0 flex-1 text-xl font-semibold leading-snug">{goal.title}</h1>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 pl-7 text-xs text-[var(--text-secondary)]">
          <span className="flex items-center gap-1">
            <GoalStatusIcon status={goal.status} />
            {t(`status.${goal.status}`)}
          </span>
          <span>·</span>
          <span>{t('detail.doneMet', { met, total })}</span>
          {goal.stalled && <GoalStalledTag />}
        </div>
        {goal.description && (
          <div className="mt-3 pl-7 text-sm">
            <MarkdownRenderer content={goal.description} workingDir="" />
          </div>
        )}

        {goal.status === 'planning' && (
          <Card className="mt-4 border-[var(--accent-cta-bg)]" title={t('plan.title')}>
            {goal.plan ? (
              <div className="text-sm" data-testid="goal-plan">
                <MarkdownRenderer content={goal.plan} workingDir="" />
              </div>
            ) : (
              <p className="text-sm text-[var(--text-secondary)]">{t('plan.drafting', { name: goal.owner_name })}</p>
            )}
            <div className="mt-3 flex items-center gap-3">
              {can.confirmPlan && (
                <Button variant="cta" size="sm" compact disabled={busy} onClick={() => void act('confirm-plan')}>
                  {t('action.confirmPlan')}
                </Button>
              )}
              <span className="text-xs text-[var(--text-secondary)]">{can.confirmPlan ? t('plan.confirmHint') : t('plan.waitProposer', { name: goal.proposer_name })}</span>
            </div>
          </Card>
        )}

        <DoneConditions goal={goal} spaceId={spaceId} canManage={can.manage} canRunChecks={can.runChecks}>
          <div className="grid gap-2 sm:grid-cols-2">
            {goal.key_results.map((kr) => <KrCard key={kr.id} kr={kr} />)}
          </div>
        </DoneConditions>

        <ContractCard goal={goal} spaceId={spaceId} canManage={can.manage} usedTokens={tokens} />

        {goal.merge_requests.length > 0 && (
          <Section title={t('merge.title')} extra={<span className="text-xs text-[var(--text-tertiary)]">{goal.merge_requests.length}</span>}>
            <MergeRequests items={goal.merge_requests} spaceId={spaceId} canManage={can.manage} />
          </Section>
        )}

        <Section title={t('detail.issues')} extra={<span className="text-xs text-[var(--text-tertiary)]">{goal.issues.length}</span>}>
          {goal.issues.length ? (
            <ul className="overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]" aria-label={t('detail.issues')}>
              {buildIssueTree(goal.issues).map((node) => (
                <IssueTreeRow key={node.issue.id} node={node} depth={0} onOpen={(id) => navigate(teamPath(spaceId, `issues/${id}`))} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-[var(--text-secondary)]">{t('detail.noIssues')}</p>
          )}
        </Section>

        <Section
          title={t('detail.subGoals')}
          extra={
            goal.status !== 'achieved' && goal.status !== 'cancelled' && (
              <Button variant="secondary" tone="quiet" size="xxs" compact className="ml-auto" onClick={() => setCreatingSub(true)}>
                {t('detail.addSubGoal')}
              </Button>
            )
          }
        >
          {goal.sub_goals.length ? (
            <ul className="space-y-1">
              {goal.sub_goals.map((g) => {
                const p = goalProgress(g);
                return (
                  <li key={g.id}>
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-[var(--surface-hover)]"
                      onClick={() => navigate(teamPath(spaceId, `goals/${g.id}`))}
                    >
                      <GoalStatusIcon status={g.status} />
                      <span className="min-w-0 flex-1 truncate">{g.title}</span>
                      {g.stalled && <GoalStalledTag />}
                      <span className="shrink-0 text-xs text-[var(--text-secondary)]">{g.owner_name}</span>
                      <span className="shrink-0 text-xs tabular-nums text-[var(--text-tertiary)]">
                        {p.met}/{p.total}
                      </span>
                      <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" />
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-sm text-[var(--text-secondary)]">{t('detail.noSubGoals')}</p>
          )}
        </Section>

        <Section title={t('timeline.title')}>
          <ol className="space-y-3" aria-label={t('timeline.title')}>
            {goal.updates.map((u) => <UpdateItem key={u.id} update={u} />)}
          </ol>
          <div ref={commentRef} className="mt-4">
            <Textarea value={comment} onChange={setComment} rows={3} aria-label={t('timeline.comment')} placeholder={t('timeline.commentPlaceholder')} />
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="text-xs text-[var(--text-secondary)]">{t('timeline.commentHint')}</span>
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
      </div>
      <CreateGoalDialog
        open={creatingSub}
        onOpenChange={setCreatingSub}
        spaceId={spaceId}
        goals={[goal, ...goal.sub_goals]}
        defaultParentId={goal.id}
        onCreated={(g) => navigate(teamPath(spaceId, `goals/${g.id}`))}
      />
    </TeamPage>
  );
}

function KrCard({ kr }: { kr: GoalKeyResult }) {
  const { t } = useTranslation('teamGoals');
  return (
    <Card className="flex flex-col gap-1.5">
      <div className="flex items-start gap-2" data-kr-id={kr.id}>
        <span className="min-w-0 flex-1 text-sm font-medium" title={kr.name}>
          {kr.name}
        </span>
        {kr.met ? (
          <span className="flex shrink-0 items-center gap-1 text-xs" style={{ color: GOAL_STATUS_LOOK.achieved.color }}>
            <CheckCircle2 size={13} aria-hidden />
            {t('kr.met')}
          </span>
        ) : (
          <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{t('kr.notMet')}</span>
        )}
      </div>
      <div className="flex items-end justify-between gap-2">
        <div>
          <div className="text-lg font-semibold tabular-nums">{fmtValue(kr.current_value, kr.unit)}</div>
          <div className="text-xs text-[var(--text-secondary)]">
            {t('kr.target')} {COMPARATOR_SIGN[kr.comparator]} {fmtValue(kr.target_value, kr.unit)}
          </div>
        </div>
        <Sparkline values={krSeries(kr)} target={kr.target_value} met={kr.met} />
      </div>
    </Card>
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

function KrChanges({ changes }: { changes: KrChange[] }) {
  const { t } = useTranslation('teamGoals');
  if (!changes.length) return <p className="text-xs text-[var(--text-secondary)]">{t('timeline.noKrChange')}</p>;
  return (
    <ul className="space-y-0.5 text-13">
      {changes.map((c, idx) => (
        <li key={idx} className="flex flex-wrap items-center gap-x-2">
          <span className="font-medium">{c.name}</span>
          <span className="tabular-nums">
            {c.prev_value} → {c.value}
          </span>
          {(c.evidence ?? []).map((ev, j) =>
            ev.type === 'ci' ? (
              <a key={j} href={ev.url} target="_blank" rel="noreferrer" className="text-xs text-[var(--accent-cta-bg)] hover:underline">
                {t('evidence.ci')}
              </a>
            ) : (
              <span key={j} className="text-xs text-[var(--text-secondary)]">
                {t(`evidence.${ev.type}`)}
              </span>
            ),
          )}
        </li>
      ))}
    </ul>
  );
}

function UpdateItem({ update: u }: { update: GoalUpdate }) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  const fieldList = useContractFieldList();
  const author = u.author_name || catalog.actorName(u.author_type, u.author_id) || t('timeline.system');
  const when = <span className="text-xs text-[var(--text-tertiary)]">{fmtTime(u.created_at)}</span>;
  if (u.kind === 'system') {
    const contract = u.event === 'contract_updated' ? parseContractUpdate(u.content) : null;
    return (
      <li className="flex items-center gap-2 text-13 text-[var(--text-secondary)]" data-update-kind="system">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text-tertiary)]" aria-hidden />
        <span className="min-w-0 flex-1">
          {t(`event.${u.event}`, { defaultValue: u.event })}
          {contract ? ` · v${contract.version} · ${fieldList(contract.fields)}` : u.content && ` · ${u.content}`}
        </span>
        {when}
      </li>
    );
  }
  const head = (label: string) => (
    <div className="mb-1.5 flex items-center gap-2 text-sm">
      <ActorAvatar name={author} type={u.author_type} id={u.author_id} hoverCard />
      <span className="font-medium">{author}</span>
      <span className="text-xs text-[var(--text-secondary)]">{label}</span>
      <span className="flex-1" />
      {when}
    </div>
  );
  if (u.kind === 'comment') {
    return (
      <li data-update-kind="comment">
        {head(t('timeline.commented'))}
        <div className="pl-6 text-sm">
          <MarkdownRenderer content={u.content} workingDir="" />
        </div>
      </li>
    );
  }
  // ponytail: 契约没写视图字段名，按 decisions / kr_changes 取，服务端用了 *_json 也认
  const raw = u as GoalUpdate & { decisions_json?: string[]; kr_changes_json?: KrChange[] };
  const decisions = raw.decisions ?? raw.decisions_json ?? [];
  const changes = raw.kr_changes ?? raw.kr_changes_json ?? [];
  const block = (title: string, text: string) =>
    text ? (
      <div>
        <div className="text-xs font-medium text-[var(--text-secondary)]">{title}</div>
        <div className="text-sm">
          <MarkdownRenderer content={text} workingDir="" />
        </div>
      </div>
    ) : null;
  return (
    <li data-update-kind="report">
      {head(t('timeline.reported'))}
      <div className="ml-6 space-y-2 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] p-3">
        {u.content && (
          <div className="text-sm">
            <MarkdownRenderer content={u.content} workingDir="" />
          </div>
        )}
        <div>
          <div className="text-xs font-medium text-[var(--text-secondary)]">{t('timeline.krChanges')}</div>
          <KrChanges changes={changes} />
        </div>
        {block(t('timeline.achievements'), u.achievements)}
        {block(t('timeline.nextSteps'), u.next_steps)}
        {block(t('timeline.risks'), u.risks)}
        {block(t('timeline.abandoned'), u.abandoned ?? '')}
        {decisions.length > 0 && (
          <div className="rounded-lg bg-[var(--warning-bg-soft)] px-3 py-2">
            <div className="text-xs font-medium text-[var(--warning-fg)]">{t('timeline.decisions')}</div>
            <ul className="list-disc pl-4 text-sm">
              {decisions.map((d, i) => (
                <li key={i}>{d}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </li>
  );
}
