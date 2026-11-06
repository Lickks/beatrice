/**
 * 目标详情：顶栏「目标」（点回列表）+ 按状态和身份出现的操作（确认判据 / 确认达成 / 退回 / 取消）+「属性」开关。
 * 主栏：暂停横幅 → 标题、状态与判据进度 → 现在在干什么 / 在等什么 → 描述 → 判据 → 工作账本（里程碑、尝试、已知事实、
 * 待定决策、第二意见）→ 迭代 → 委托单 → 合并请求 → 任务树 → 子目标 → 时间线和留言框。
 * 右栏：属性（状态、负责人、提出人、截止、上级目标、换路阶梯、合并方式、自动达成、顾问）和用量。
 * 收到 `goal:*`、`goal_update:created`、`goal_ledger:*`、`goal_iteration:*`、`goal_check:updated`、`issue:*` 或 reset 重取；本目标被删回列表。
 */
import { ChevronDown, ChevronRight, Clock, Target } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input, Textarea } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { LoadFailed } from '../components/LoadStates';
import { useBackLink, type BackLink } from '../components/backLink';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import { revealBottom } from '../components/scrollFollow';
import { TeamPage } from '../components/TeamPage';
import { ContractCard, useContractFieldList } from '../goals/ContractCard';
import { CreateGoalDialog } from '../goals/CreateGoalDialog';
import { DoneConditions } from '../goals/DoneConditions';
import { goalApi } from '../goals/goalApi';
import { GoalPausedTag, GoalStatusIcon } from '../goals/GoalBits';
import { useGoalErrorText, useGoalRunner } from '../goals/GoalActionBits';
import { MergeRequests } from '../goals/MergeRequests';
import { PauseBanner } from '../goals/PauseBanner';
import {
  buildIssueTree,
  type GoalDetail,
  type GoalIssue,
  type GoalIteration,
  type GoalUpdate,
  type IssueNode,
  type LedgerEntry,
  type MilestoneNode,
  goalActions,
  milestoneTree,
  parseContractUpdate,
  usageTokens,
  verifierProgress,
} from '../goals/model';
import { useIssueCatalog } from '../issues/catalog';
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

/** 现在在干什么 / 在等什么：一行说清（时间用 fmtTime，轮次用 iteration / runs）。 */
function WaitLine({ goal }: { goal: GoalDetail }) {
  const { t } = useTranslation('teamGoals');
  const wait = goal.wait;
  if (!wait) return null;
  let text: string;
  if (wait.kind === 'backoff' || wait.kind === 'quota') text = t(`wait.${wait.kind}`, { time: fmtTime(wait.until) });
  else if (wait.kind === 'iterating') text = t('wait.iterating', { n: wait.iteration });
  else if (wait.kind === 'work') text = t('wait.work', { n: wait.iteration, runs: wait.runs });
  else if (wait.kind === 'verifying') text = t('wait.verifying', { n: wait.iteration });
  else text = t(`wait.${wait.kind}`);
  return (
    <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 pl-7 text-xs text-[var(--text-secondary)]" data-testid="goal-wait">
      <Clock size={13} className="shrink-0" aria-hidden />
      <span>{text}</span>
      {goal.ladder_level > 0 && (
        <span className="rounded-full bg-[var(--surface-hover)] px-1.5 py-0.5 font-medium">{t(`ladder.${goal.ladder_level}`)}</span>
      )}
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
  const { met, total } = verifierProgress(goal);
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
      {can.confirmVerifier && (
        <Button variant="cta" size="sm" compact disabled={busy} onClick={() => void run(() => goalApi.confirmVerifier(goal.id))}>
          {t('action.confirmVerifier')}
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
        <Button variant={goal.status === 'verified' ? 'cta' : 'secondary'} size="sm" compact disabled={busy} onClick={() => void act('achieve')}>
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
    <div className="space-y-3 py-3 pl-3">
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
            <ActorAvatar name={goal.proposer_name} type="member" id={goal.proposer_id} />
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
        <PropRow label={t('field.ladder')}>{t(`ladder.${goal.ladder_level}`)}</PropRow>
        <PropRow label={t('field.mergePolicy')}>{t(`mergePolicy.${goal.merge_policy}`)}</PropRow>
        <PropRow label={t('field.autoAchieve')}>{goal.auto_achieve ? t('contract.on') : t('contract.off')}</PropRow>
        {goal.consultant_id && (
          <PropRow label={t('field.consultant')}>
            <span className="flex min-w-0 items-center gap-1.5">
              <ActorAvatar name={goal.consultant_name} type="employee" id={goal.consultant_id} hoverCard />
              <span className="truncate">{goal.consultant_name}</span>
            </span>
          </PropRow>
        )}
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
        {usage?.budget && (
          <p className="mt-1 text-xs tabular-nums text-[var(--text-secondary)]">
            {t('usage.budget', { used: fmtTokens(usage.budget.used), limit: fmtTokens(usage.budget.limit) })}
          </p>
        )}
        {usage && (usage.burn_per_day ?? 0) > 0 && <p className="mt-1 text-xs text-[var(--text-secondary)]">{t('usage.burn', { tokens: fmtTokens(usage.burn_per_day ?? 0) })}</p>}
        {usage?.projected_exhaust_at && <p className="mt-1 text-xs text-[var(--text-secondary)]">{t('usage.exhaust', { time: fmtTime(usage.projected_exhaust_at) })}</p>}
      </Card>
    </div>
  );

  return (
    <TeamPage title={crumb} actions={actions} aside={aside}>
      <div className="mx-auto max-w-4xl px-6 pb-10 pt-4">
        <PauseBanner goal={goal} spaceId={spaceId} canResume={can.resume} />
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
          <span>{t('verifier.progress', { met, total })}</span>
          {goal.paused && <GoalPausedTag />}
        </div>
        <WaitLine goal={goal} />
        {goal.description && (
          <div className="mt-3 pl-7 text-sm">
            <MarkdownRenderer content={goal.description} workingDir="" />
          </div>
        )}

        <DoneConditions goal={goal} spaceId={spaceId} canManage={can.manage} canRunChecks={can.runChecks} />

        <LedgerSection goal={goal} spaceId={spaceId} canAnswer={can.answer} />

        <Iterations items={goal.iterations} />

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
                const p = verifierProgress(g);
                return (
                  <li key={g.id}>
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-[var(--surface-hover)]"
                      onClick={() => navigate(teamPath(spaceId, `goals/${g.id}`))}
                    >
                      <GoalStatusIcon status={g.status} />
                      <span className="min-w-0 flex-1 truncate">{g.title}</span>
                      {g.paused && <GoalPausedTag />}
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
  const answered = !!entry.answered_at;
  return (
    <li className="px-3 py-2">
      <p className="text-sm font-medium">{entry.title}</p>
      {entry.detail && <p className="mt-0.5 whitespace-pre-wrap break-words text-xs text-[var(--text-secondary)]">{entry.detail}</p>}
      {entry.options.length > 0 && (
        <ul className="mt-1 list-disc pl-5 text-xs text-[var(--text-secondary)]">
          {entry.options.map((o) => (
            <li key={o}>{o}</li>
          ))}
        </ul>
      )}
      {entry.default && <p className="mt-1 text-xs text-[var(--text-tertiary)]">{t('ledger.default', { value: entry.default })}</p>}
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

function LedgerSection({ goal, spaceId, canAnswer }: { goal: GoalDetail; spaceId: string; canAnswer: boolean }) {
  const { t } = useTranslation('teamGoals');
  const { error, run } = useGoalRunner(spaceId);
  const l = goal.ledger;
  const empty = !l.milestones.length && !l.attempts.length && !l.facts.length && !l.decisions.length && !l.consults.length;
  if (empty) return null;
  const latest = l.consults[0];
  return (
    <Section title={t('ledger.title')}>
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
      {l.decisions.length > 0 && (
        <LedgerGroup title={t('ledger.decisions')}>
          {l.decisions.map((entry) => (
            <DecisionRow key={entry.id} entry={entry} canAnswer={canAnswer} onAnswer={(id, text) => run(() => goalApi.answer(id, text))} />
          ))}
        </LedgerGroup>
      )}
      {latest && (
        <LedgerGroup title={t('ledger.consults')}>
          <li className="px-3 py-2">
            <p className="text-sm font-medium">{latest.title}</p>
            {latest.detail && <p className="mt-0.5 whitespace-pre-wrap break-words text-xs text-[var(--text-secondary)]">{latest.detail}</p>}
          </li>
        </LedgerGroup>
      )}
    </Section>
  );
}

function IterationRow({ iteration: it }: { iteration: GoalIteration }) {
  const { t } = useTranslation('teamGoals');
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 text-xs">
      <span className="text-sm font-medium">{t('iteration.seq', { n: it.seq })}</span>
      <span className="text-[var(--text-secondary)]">{t(`iteration.role.${it.role}`)}</span>
      <span className="tabular-nums text-[var(--text-secondary)]">{it.passed ?? '—'} / {it.total ?? '—'}</span>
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
    <Section title={t('iteration.title')}>
      <ul className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]" aria-label={t('iteration.title')}>
        {shown.map((it) => <IterationRow key={it.id} iteration={it} />)}
      </ul>
      {items.length > 5 && (
        <Button variant="secondary" tone="quiet" size="xxs" compact className="mt-1.5" onClick={() => setAll((v) => !v)}>
          {all ? t('iteration.less') : t('iteration.more')}
        </Button>
      )}
    </Section>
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
