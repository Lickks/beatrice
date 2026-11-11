/**
 * 目标的五段（ADR-0036）：最终目标（标题 + 说明）、改动范围、约束、达成条件、停止条件。
 * 新建弹窗和详情页的「修改目标」共用一套输入。详情页上达成条件和最近一次评估合成一张清单，其余三段折叠在「目标约定」里。
 * 详情页的折叠只有两种样子：整行的 DisclosureRow（箭头在最左、右边放时间），挂在某一行下面的 SubToggle（证据、完成审计）。
 */
import { CheckCircle2, ChevronDown, ChevronRight, Circle, CircleSlash, Info, XCircle } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { ProjectDialog } from '../projects/controls';
import { goalApi } from './goalApi';
import { useGoalErrorText } from './GoalActionBits';
import { type GoalEvaluation, type GoalSectionsDraft, sectionsReady, type TeamGoal } from './model';

export const EMPTY_SECTIONS: GoalSectionsDraft = { title: '', description: '', scope: '', constraints: '', done_when: '', stop_if: '' };

export const sectionsOf = (goal: TeamGoal): GoalSectionsDraft => ({
  title: goal.title,
  description: goal.description,
  scope: goal.scope,
  constraints: goal.constraints,
  done_when: goal.done_when,
  stop_if: goal.stop_if,
});

/** 达成条件单列，其余三段（改动范围、约束、停止条件）在新建时收进「边界」、在详情里收进「目标约定」 */
const FOLDED_SECTIONS = ['scope', 'constraints', 'stop_if'] as const;

/**
 * 五段的输入，按轻重排：最终目标是无框的大标题，说明紧跟（空着只有一行高，打字自动长高）；达成条件只有标题和一个输入框，
 * 怎么写、举例放在灰字里，「判不了」的反例和评估怎么核对放在标题旁的 ⓘ 提示里；改动范围、约束、停止条件收在
 * 「边界（可选）」里，写过任何一段时打开就是展开的。
 */
export function GoalSectionsFields({ value, onChange, autoFocus }: { value: GoalSectionsDraft; onChange: (patch: Partial<GoalSectionsDraft>) => void; autoFocus?: boolean }) {
  const { t } = useTranslation('teamGoals');
  const [bounds, setBounds] = useState(() => FOLDED_SECTIONS.some((key) => value[key].trim()));
  return (
    <div className="space-y-4">
      <div>
        <input
          autoFocus={autoFocus}
          aria-label={t('field.title')}
          placeholder={t('section.objectivePlaceholder')}
          className="w-full bg-transparent py-1 text-lg font-medium outline-none placeholder:text-[var(--chat-input-placeholder-subtle)]"
          value={value.title}
          onChange={(e) => onChange({ title: e.target.value })}
        />
        <textarea
          aria-label={t('field.description')}
          placeholder={t('section.descriptionPlaceholder')}
          rows={1}
          className="mt-1 w-full resize-none bg-transparent text-sm outline-none [field-sizing:content] placeholder:text-[var(--chat-input-placeholder-subtle)]"
          value={value.description}
          onChange={(e) => onChange({ description: e.target.value })}
        />
      </div>

      <section aria-label={t('section.doneTitle')}>
        <h3 className="mb-2 flex items-center gap-1 text-sm font-medium">
          {t('section.doneTitle')}
          <span className="text-[var(--error-fg)]" aria-hidden>
            *
          </span>
          <TeamTip
            text={
              <span className="block max-w-[340px] whitespace-normal">
                {t('section.done_whenHint')}
                <span className="mt-1.5 block opacity-75">{t('section.vagueExample')}</span>
              </span>
            }
          >
            <button type="button" aria-label={t('section.doneHelp')} className="ml-0.5 rounded text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]">
              <Info size={14} aria-hidden />
            </button>
          </TeamTip>
        </h3>
        <Textarea value={value.done_when} onChange={(done_when) => onChange({ done_when })} rows={3} aria-label={t('section.done_when')} placeholder={t('section.done_whenPlaceholder')} />
      </section>

      <section aria-label={t('section.boundsTitle')}>
        <button type="button" aria-expanded={bounds} onClick={() => setBounds((v) => !v)} className="flex w-full items-center gap-2 text-left">
          {bounds ? <ChevronDown size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden /> : <ChevronRight size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />}
          <span className="shrink-0 text-sm font-medium">{t('section.boundsTitle')}</span>
          <span className="min-w-0 truncate text-xs text-[var(--text-tertiary)]">{t('section.boundsSummary')}</span>
        </button>
        {bounds && (
          <div className="mt-2 space-y-3 pl-[22px]">
            {FOLDED_SECTIONS.map((key) => (
              <label key={key} className="block">
                <span className="mb-1 block text-xs">
                  <span className="font-medium">{t(`section.${key}`)}</span>
                  <span className="ml-2 text-[var(--text-tertiary)]">{t(`section.${key}Hint`)}</span>
                </span>
                <Textarea value={value[key]} onChange={(text) => onChange({ [key]: text })} rows={2} aria-label={t(`section.${key}`)} placeholder={t(`section.${key}Placeholder`)} />
              </label>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/** 修改目标的五段：只提交改了的段。 */
export function EditGoalSectionsDialog({ goal, open, onOpenChange, onSaved }: { goal: TeamGoal; open: boolean; onOpenChange: (open: boolean) => void; onSaved: () => void }) {
  const { t } = useTranslation('teamGoals');
  const errorText = useGoalErrorText();
  const [draft, setDraft] = useState<GoalSectionsDraft>(() => sectionsOf(goal));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    setDraft(sectionsOf(goal));
    setError('');
  }, [open, goal]);
  const before = sectionsOf(goal);
  const changed = (Object.keys(draft) as (keyof GoalSectionsDraft)[]).filter((k) => draft[k].trim() !== before[k].trim());
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await goalApi.patch(goal.id, Object.fromEntries(changed.map((k) => [k, draft[k].trim()])));
      onOpenChange(false);
      onSaved();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ProjectDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('section.editTitle')}
      width={640}
      footer={
        <>
          {error && <span className="mr-auto self-center text-xs text-[var(--error-fg)]">{error}</span>}
          <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
            {t('action.cancel')}
          </Button>
          <Button variant="cta" size="md" disabled={!changed.length || !sectionsReady(draft) || busy} loading={busy} onClick={() => void save()}>
            {t('section.save')}
          </Button>
        </>
      }
    >
      <GoalSectionsFields value={draft} onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))} />
    </ProjectDialog>
  );
}

/**
 * 目标详情里整行的折叠：左边箭头（展开时转 90°，`lead` 可换成转圈 / 圆点，这时整行不可点），标题 14px、摘要 13px 次要色，
 * 右边 `meta`（时间）；整行可点、悬停有底色。行往两侧各伸出 8px，让箭头和标题对齐到正文边。
 */
export function DisclosureRow({ title, summary, meta, open, onToggle, strong, lead }: {
  title: ReactNode;
  summary?: ReactNode;
  meta?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
  strong?: boolean;
  lead?: ReactNode;
}) {
  const body = (
    <>
      <span className="flex w-3.5 shrink-0 items-center justify-center" aria-hidden>
        {lead ?? <ChevronRight size={14} className={cn('text-[var(--text-tertiary)] transition-transform', open && 'rotate-90')} />}
      </span>
      <span className={cn('shrink-0 text-sm text-[var(--text-primary)]', strong && 'font-medium')}>{title}</span>
      <span className="min-w-0 flex-1 truncate text-13 text-[var(--text-secondary)]">{summary}</span>
      {meta && <span className="shrink-0 text-xs tabular-nums text-[var(--text-tertiary)]">{meta}</span>}
    </>
  );
  const cls = '-mx-2 flex w-[calc(100%+16px)] min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left';
  return onToggle ? (
    <button type="button" aria-expanded={!!open} onClick={onToggle} className={cn(cls, 'hover:bg-[var(--surface-hover)]')}>
      {body}
    </button>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/** 挂在某一行下面的小折叠（证据、完成审计），和运行卡的「查看执行过程」同一个样子 */
export function SubToggle({ label, open, onToggle }: { label: string; open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="mt-0.5 flex items-center gap-1 py-0.5 text-13 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
    >
      <ChevronRight size={12} className={cn('shrink-0 transition-transform', open && 'rotate-90')} aria-hidden />
      {label}
    </button>
  );
}

/** 详情页的折叠段（目标约定、工作记录）：一行 DisclosureRow，点开才渲染内容。 */
export function Fold({ title, summary, children, className }: { title: string; summary?: string; children: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label={title} className={className}>
      <DisclosureRow title={title} summary={summary} open={open} onToggle={() => setOpen((v) => !v)} strong />
      {open && <div className="pb-2 pl-[22px] pt-1">{children}</div>}
    </section>
  );
}

const lineCount = (text: string) => text.split('\n').filter((l) => l.trim()).length;

/** 目标约定：改动范围、约束、停止条件，在标题下面，默认折叠，摘要写每段几条；空的段写「没写」。改在页头「编辑」。 */
export function GoalSectionsView({ goal, className }: { goal: TeamGoal; className?: string }) {
  const { t } = useTranslation('teamGoals');
  const summary = FOLDED_SECTIONS.map((key) => {
    const n = lineCount(goal[key]);
    return `${t(`section.${key}`)} ${n ? t('section.lines', { n }) : t('section.none')}`;
  }).join(' · ');
  return (
    <Fold title={t('section.title')} summary={summary} className={className}>
      <dl className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
        {FOLDED_SECTIONS.map((key) => (
          <div key={key} className="grid gap-1 px-3 py-2 sm:grid-cols-[96px_minmax(0,1fr)]" data-goal-section={key}>
            <dt className="text-13 text-[var(--text-secondary)]">{t(`section.${key}`)}</dt>
            <dd className="whitespace-pre-wrap break-words text-sm">
              {goal[key].trim() || <span className="text-[var(--text-tertiary)]">{t('section.none')}</span>}
            </dd>
          </div>
        ))}
      </dl>
    </Fold>
  );
}

const VERDICT_ICON = {
  met: <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-[var(--diff-add-fg)]" aria-hidden />,
  not_met: <XCircle size={14} className="mt-0.5 shrink-0 text-[var(--error-fg)]" aria-hidden />,
  stop: <CircleSlash size={14} className="mt-0.5 shrink-0 text-[var(--warning-fg)]" aria-hidden />,
};

function EvaluationItemRow({ item }: { item: GoalEvaluation['items'][number] }) {
  const { t } = useTranslation('teamGoals');
  const [open, setOpen] = useState(false);
  return (
    <li className="px-3 py-2" data-met={item.met}>
      <div className="flex items-start gap-2">
        {item.met ? VERDICT_ICON.met : VERDICT_ICON.not_met}
        <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm">{item.condition}</p>
      </div>
      {item.evidence && (
        <div className="pl-[22px]">
          <SubToggle label={t('evaluation.evidence')} open={open} onToggle={() => setOpen((v) => !v)} />
          {open && <p className="mt-0.5 whitespace-pre-wrap break-words text-sm text-[var(--text-secondary)]">{item.evidence}</p>}
        </div>
      )}
    </li>
  );
}

/**
 * 达成条件：最近一次评估逐条的结论（证据在条件下面点开看）；还没评估过就按达成条件一行一条列出，都写「未评估」。
 * 标题旁写满足几条和评估是哪一轮。
 */
/** 正文「达成条件」一节的锚点，目标右栏「进度」点了滚过来 */
export const GOAL_DONE_WHEN_ID = 'goal-done-when';

export function DoneConditions({ goal, evaluation }: { goal: TeamGoal; evaluation: GoalEvaluation | null }) {
  const { t } = useTranslation('teamGoals');
  const items = evaluation?.items ?? [];
  const lines = goal.done_when.split('\n').map((l) => l.trim()).filter(Boolean);
  return (
    <section id={GOAL_DONE_WHEN_ID} aria-label={t('section.done_when')} className="mt-6 scroll-mt-4" data-testid="goal-evaluation">
      <header className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <h2 className="text-sm font-medium">{t('section.done_when')}</h2>
        {items.length > 0 && <span className="text-13 tabular-nums text-[var(--text-secondary)]">{t('evaluation.progress', { met: items.filter((i) => i.met).length, total: items.length })}</span>}
        <span className="text-xs text-[var(--text-tertiary)]">
          {evaluation ? t('evaluation.when', { n: evaluation.iteration, time: new Date(evaluation.at).toLocaleString() }) : t('evaluation.none')}
        </span>
      </header>
      <div className="overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
        {evaluation && (
          <div className="flex items-start gap-2 border-b border-[var(--border-default)] px-3 py-2 text-sm" data-verdict={evaluation.verdict}>
            {VERDICT_ICON[evaluation.verdict]}
            <span className="font-medium">{t(`evaluation.verdict.${evaluation.verdict}`)}</span>
            {evaluation.summary && <span className="min-w-0 flex-1 text-[var(--text-secondary)]">{evaluation.summary}</span>}
          </div>
        )}
        <ul className="divide-y divide-[var(--border-default)]" aria-label={t('evaluation.items')}>
          {items.length
            ? items.map((item, i) => <EvaluationItemRow key={i} item={item} />)
            : lines.map((line, i) => (
                <li key={i} className="flex items-start gap-2 px-3 py-2">
                  <Circle size={14} className="mt-0.5 shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                  <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm">{line}</p>
                  <span className="shrink-0 text-13 text-[var(--text-tertiary)]">{t('evaluation.notEvaluated')}</span>
                </li>
              ))}
        </ul>
      </div>
    </section>
  );
}
