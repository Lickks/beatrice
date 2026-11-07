/**
 * 目标的五段（ADR-0036）：最终目标（标题 + 说明）、改动范围、约束、达成条件、停止条件。
 * 新建弹窗和详情页的「修改目标」共用一套输入；详情页按段展示，最近一次评估逐条列出结论和证据。
 */
import { CheckCircle2, CircleSlash, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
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

/** 详情页的四段（最终目标在页头）：空的段写「没写」。 */
export function GoalSectionsView({ goal, canManage, onEdit }: { goal: TeamGoal; canManage: boolean; onEdit: () => void }) {
  const { t } = useTranslation('teamGoals');
  return (
    <section aria-label={t('section.title')} className="mt-6">
      <header className="mb-2 flex items-center gap-2">
        <h2 className="text-sm font-medium">{t('section.title')}</h2>
        {canManage && (
          <Button variant="secondary" tone="quiet" size="xxs" compact onClick={onEdit}>
            {t('section.edit')}
          </Button>
        )}
      </header>
      <dl className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
        {GOAL_SECTIONS.map((key) => (
          <div key={key} className="grid gap-1 px-3 py-2 sm:grid-cols-[96px_minmax(0,1fr)]" data-goal-section={key}>
            <dt className="text-xs text-[var(--text-secondary)]">{t(`section.${key}`)}</dt>
            <dd className="whitespace-pre-wrap break-words text-sm">
              {goal[key].trim() || <span className="text-[var(--text-tertiary)]">{t('section.none')}</span>}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const VERDICT_ICON = {
  met: <CheckCircle2 size={14} className="shrink-0 text-[var(--diff-add-fg)]" aria-hidden />,
  not_met: <XCircle size={14} className="shrink-0 text-[var(--error-fg)]" aria-hidden />,
  stop: <CircleSlash size={14} className="shrink-0 text-[var(--warning-fg)]" aria-hidden />,
};

/** 最近一次独立评估：结论、一句话总结，逐条条件和证据。 */
export function EvaluationCard({ evaluation }: { evaluation: GoalEvaluation | null }) {
  const { t } = useTranslation('teamGoals');
  return (
    <section aria-label={t('evaluation.title')} className="mt-6" data-testid="goal-evaluation">
      <header className="mb-2 flex items-center gap-2">
        <h2 className="text-sm font-medium">{t('evaluation.title')}</h2>
        {evaluation && (
          <span className="text-xs text-[var(--text-tertiary)]">
            {t('evaluation.when', { n: evaluation.iteration, time: new Date(evaluation.at).toLocaleString() })}
          </span>
        )}
      </header>
      {!evaluation ? (
        <p className="text-sm text-[var(--text-secondary)]">{t('evaluation.none')}</p>
      ) : (
        <div className="overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
          <div className="flex items-start gap-2 px-3 py-2 text-sm" data-verdict={evaluation.verdict}>
            {VERDICT_ICON[evaluation.verdict]}
            <span className="font-medium">{t(`evaluation.verdict.${evaluation.verdict}`)}</span>
            {evaluation.summary && <span className="min-w-0 flex-1 text-[var(--text-secondary)]">{evaluation.summary}</span>}
          </div>
          {evaluation.items.length > 0 && (
            <ul className="divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]" aria-label={t('evaluation.items')}>
              {evaluation.items.map((item, i) => (
                <li key={i} className="flex items-start gap-2 px-3 py-2" data-met={item.met}>
                  {item.met ? VERDICT_ICON.met : VERDICT_ICON.not_met}
                  <div className="min-w-0 flex-1">
                    <p className="whitespace-pre-wrap break-words text-sm">{item.condition}</p>
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-xs text-[var(--text-secondary)]">{item.evidence}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
