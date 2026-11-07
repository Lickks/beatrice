/**
 * 新建目标：五段（最终目标、改动范围、约束、达成条件、停止条件）+ 负责人、截止日、额度上限（预填，必填）。
 * 最终目标和达成条件必填；建好立即开工，达成由独立的 AI 评估逐条核对（ADR-0036）。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

import { teamApi } from '../api';
import { DateChip } from '../issues/pickers';
import { Field, ProjectDialog } from '../projects/controls';
import { useGoalErrorText } from './GoalActionBits';
import { OwnerPicker } from './GoalBits';
import { EMPTY_SECTIONS, GoalSectionsFields } from './GoalSections';
import { DEFAULT_TOKEN_BUDGET, type GoalSectionsDraft, sectionsReady, type TeamGoal, validBudget } from './model';

export function CreateGoalDialog({
  open,
  onOpenChange,
  spaceId,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  onCreated: (goal: TeamGoal) => void;
}) {
  const { t } = useTranslation('teamGoals');
  const errorText = useGoalErrorText();
  const [sections, setSections] = useState<GoalSectionsDraft>(EMPTY_SECTIONS);
  const [owner, setOwner] = useState('');
  const [budget, setBudget] = useState(DEFAULT_TOKEN_BUDGET);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setSections(EMPTY_SECTIONS);
    setOwner('');
    setBudget(DEFAULT_TOKEN_BUDGET);
    setDueDate(null);
    setError('');
  }, [open]);

  const canCreate = sectionsReady(sections) && !!owner && validBudget(budget) && !busy;

  const submit = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError('');
    const at = owner.indexOf(':');
    try {
      const goal = await teamApi.post<TeamGoal>(`/team/v1/spaces/${spaceId}/goals`, {
        ...Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, v.trim()])),
        owner_type: owner.slice(0, at),
        owner_id: owner.slice(at + 1),
        due_date: dueDate,
        token_budget: Number(budget),
      });
      onOpenChange(false);
      onCreated(goal);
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
      title={t('create.title')}
      width={640}
      footer={
        <>
          {error && <span className="mr-auto self-center text-xs text-[var(--error-fg)]">{error}</span>}
          <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
            {t('action.cancel')}
          </Button>
          <Button variant="cta" size="md" disabled={!canCreate} loading={busy} onClick={() => void submit()}>
            {t('action.create')}
          </Button>
        </>
      }
    >
      <GoalSectionsFields value={sections} onChange={(patch) => setSections((d) => ({ ...d, ...patch }))} autoFocus />

      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          {t('field.owner')}
          <OwnerPicker value={owner} onChange={setOwner} />
        </span>
        <DateChip label={t('field.dueDate')} value={dueDate} onChange={setDueDate} />
      </div>

      <Field label={t('field.tokenBudget')} hint={t('create.budgetHint')}>
        <Input value={budget} onChange={setBudget} size="sm" type="number" min={1} ariaLabel={t('field.tokenBudget')} />
      </Field>

      <p className="text-xs text-muted-foreground">{t('create.achieveHint')}</p>
    </ProjectDialog>
  );
}
