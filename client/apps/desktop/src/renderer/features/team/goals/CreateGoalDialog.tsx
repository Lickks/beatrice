/**
 * 新建目标：要达成的结果、描述、负责人、截止日、额度上限（预填，必填）和判据（检查清单），一屏放完。
 * 一条检查都不写也能建（目标从负责人起草判据开始）；判据写了一半则不放行。
 */
import { Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';

import { teamApi } from '../api';
import { DateChip } from '../issues/pickers';
import { Field, ProjectDialog } from '../projects/controls';
import { CheckDraftRow } from './CheckDraftRow';
import { useGoalErrorText } from './GoalActionBits';
import { OwnerPicker } from './GoalBits';
import {
  type CheckDraft,
  checkInputOf,
  DEFAULT_TOKEN_BUDGET,
  emptyCheck,
  filledChecks,
  type TeamGoal,
  validBudget,
  verifierIssue,
} from './model';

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
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [owner, setOwner] = useState('');
  const [budget, setBudget] = useState(DEFAULT_TOKEN_BUDGET);
  const [checks, setChecks] = useState<CheckDraft[]>([]);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setDescription('');
    setOwner('');
    setBudget(DEFAULT_TOKEN_BUDGET);
    setChecks([]);
    setDueDate(null);
    setError('');
  }, [open]);

  const issue = verifierIssue(checks);
  const canCreate = !!title.trim() && !!owner && !issue && validBudget(budget) && !busy;
  const setCheck = (i: number, patch: Partial<CheckDraft>) => setChecks((list) => list.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  const submit = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError('');
    const at = owner.indexOf(':');
    try {
      const goal = await teamApi.post<TeamGoal>(`/team/v1/spaces/${spaceId}/goals`, {
        title: title.trim(),
        description,
        owner_type: owner.slice(0, at),
        owner_id: owner.slice(at + 1),
        due_date: dueDate,
        checks: filledChecks(checks).map(checkInputOf),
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
      <Field label={t('create.resultLabel')}>
        <Input value={title} onChange={setTitle} size="sm" ariaLabel={t('field.title')} placeholder={t('create.titlePlaceholder')} autoFocus />
      </Field>
      <Field label={t('field.description')}>
        <Textarea value={description} onChange={setDescription} rows={3} aria-label={t('field.description')} />
      </Field>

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

      <div className="mb-3">
        <div className="mb-1 flex items-center justify-between">
          <span className="text-xs text-muted-foreground">{t('verifier.title')}</span>
          <Button variant="secondary" size="xs" compact onClick={() => setChecks((list) => [...list, emptyCheck()])}>
            <Plus size={12} /> {t('create.addCheck')}
          </Button>
        </div>
        {checks.length > 0 ? (
          <ul className="space-y-2" aria-label={t('verifier.title')}>
            {checks.map((c, i) => (
              <li key={i} className="flex items-start gap-1.5">
                <CheckDraftRow draft={c} onChange={(patch) => setCheck(i, patch)} />
                <button type="button" aria-label={t('create.removeCheck')} className="mt-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  onClick={() => setChecks((list) => list.filter((_, j) => j !== i))}>
                  <X size={14} />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">{t('create.checksEmpty')}</p>
        )}
        {issue && <p className="mt-1 text-xs text-[var(--error-fg)]">{t('check.incomplete')}</p>}
        <p className="mt-1.5 text-xs text-muted-foreground">{t('create.achieveHint')}</p>
      </div>
    </ProjectDialog>
  );
}
