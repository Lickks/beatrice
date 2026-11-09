/**
 * 目标的五段（ADR-0036）：最终目标（标题 + 说明）、改动范围、约束、达成条件、停止条件。
 * 新建弹窗和详情页的「修改目标」共用一套输入。详情页上达成条件和最近一次评估合成一张清单，其余三段折叠在「目标约定」里。
 */
import { CheckCircle2, ChevronDown, ChevronRight, Circle, CircleSlash, XCircle } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';

import { Field, ProjectDialog } from '../projects/controls';
import { goalApi } from './goalApi';
import { useGoalErrorText } from './GoalActionBits';
import { GOAL_SECTIONS, type GoalEvaluation, type GoalSectionsDraft, sectionsReady, type TeamGoal } from './model';

export const EMPTY_SECTIONS: GoalSectionsDraft = { title: '', description: '', scope: '', constraints: '', done_when: '', stop_if: '' };

export const sectionsOf = (goal: TeamGoal): GoalSectionsDraft => ({
  title: goal.title,
  description: goal.description,
  scope: goal.scope,
  constraints: goal.constraints,
  done_when: goal.done_when,
  stop_if: goal.stop_if,
});

/** 五段的输入：每段一个框，下面一句怎么写。 */
export function GoalSectionsFields({ value, onChange, autoFocus }: { value: GoalSectionsDraft; onChange: (patch: Partial<GoalSectionsDraft>) => void; autoFocus?: boolean }) {
  const { t } = useTranslation('teamGoals');
  return (
    <>
      <Field label={t('section.objective')}>
        <Input value={value.title} onChange={(title) => onChange({ title })} size="sm" ariaLabel={t('field.title')} placeholder={t('section.objectivePlaceholder')} autoFocus={autoFocus} />
        <Textarea value={value.description} onChange={(description) => onChange({ description })} rows={2} className="mt-1.5" aria-label={t('field.description')} placeholder={t('section.descriptionPlaceholder')} />
      </Field>
      {GOAL_SECTIONS.map((key) => (
        <Field key={key} label={t(`section.${key}`)} hint={t(`section.${key}Hint`)}>
          <Textarea value={value[key]} onChange={(text) => onChange({ [key]: text })} rows={key === 'done_when' ? 3 : 2} aria-label={t(`section.${key}`)} placeholder={t(`section.${key}Placeholder`)} />
        </Field>
      ))}
    </>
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

/** 详情页底部的折叠段：标题旁一句摘要，点开才渲染内容；`extra`（如「修改」）不随折叠。 */
export function Fold({ title, summary, extra, children }: { title: string; summary?: string; extra?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label={title} className="border-b border-[var(--border-default)]">
      <header className="flex items-center gap-2 py-2.5">
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
          {open ? <ChevronDown size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden /> : <ChevronRight size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />}
          <h2 className="shrink-0 text-sm font-medium">{title}</h2>
          {summary && <span className="min-w-0 truncate text-xs text-[var(--text-tertiary)]">{summary}</span>}
        </button>
        {extra}
      </header>
      {open && <div className="pb-4">{children}</div>}
    </section>
  );
}

/** 达成条件在上面单列，这里折叠的是其余三段 */
const FOLDED_SECTIONS = ['scope', 'constraints', 'stop_if'] as const;

const lineCount = (text: string) => text.split('\n').filter((l) => l.trim()).length;

/** 目标约定：改动范围、约束、停止条件，默认折叠，摘要写每段几条；空的段写「没写」。 */
export function GoalSectionsView({ goal, canManage, onEdit }: { goal: TeamGoal; canManage: boolean; onEdit: () => void }) {
  const { t } = useTranslation('teamGoals');
  const summary = FOLDED_SECTIONS.map((key) => {
    const n = lineCount(goal[key]);
    return `${t(`section.${key}`)} ${n ? t('section.lines', { n }) : t('section.none')}`;
  }).join(' · ');
  return (
    <Fold
      title={t('section.title')}
      summary={summary}
      extra={
        canManage && (
          <Button variant="secondary" tone="quiet" size="xxs" compact onClick={onEdit}>
            {t('section.edit')}
          </Button>
        )
      }
    >
      <dl className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
        {FOLDED_SECTIONS.map((key) => (
          <div key={key} className="grid gap-1 px-3 py-2 sm:grid-cols-[96px_minmax(0,1fr)]" data-goal-section={key}>
            <dt className="text-xs text-[var(--text-secondary)]">{t(`section.${key}`)}</dt>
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
        {item.evidence && (
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex shrink-0 items-center gap-0.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
            {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
            {t('evaluation.evidence')}
          </button>
        )}
      </div>
      {open && <p className="mt-1 whitespace-pre-wrap break-words pl-[22px] text-xs text-[var(--text-secondary)]">{item.evidence}</p>}
    </li>
  );
}

/**
 * 达成条件：最近一次评估逐条的结论（证据点开看）；还没评估过就按达成条件一行一条列出，都写「未评估」。
 * 标题旁写满足几条和评估是哪一轮。
 */
export function DoneConditions({ goal, evaluation }: { goal: TeamGoal; evaluation: GoalEvaluation | null }) {
  const { t } = useTranslation('teamGoals');
  const items = evaluation?.items ?? [];
  const lines = goal.done_when.split('\n').map((l) => l.trim()).filter(Boolean);
  return (
    <section aria-label={t('section.done_when')} className="mt-6" data-testid="goal-evaluation">
      <header className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <h2 className="text-sm font-medium">{t('section.done_when')}</h2>
        {items.length > 0 && <span className="text-xs tabular-nums text-[var(--text-secondary)]">{t('evaluation.progress', { met: items.filter((i) => i.met).length, total: items.length })}</span>}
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
                  <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{t('evaluation.notEvaluated')}</span>
                </li>
              ))}
        </ul>
      </div>
    </section>
  );
}
