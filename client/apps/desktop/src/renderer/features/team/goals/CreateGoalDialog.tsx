/**
 * 新建目标：常显标题、描述、负责人、额度上限（根目标必填）和截止日；「高级」折叠区放判据（检查清单）、
 * 范围与范围内项目、约束、不许改的文件、SSH 主机名单、合并方式、判据全过自动达成、顾问和上级目标。
 * 一条检查都不写也能建（目标从起草判据开始）；判据写了一半则不放行。
 */
import { ChevronDown, ChevronRight, Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';

import { teamApi } from '../api';
import { ActorAvatar, ActorFace } from '../avatar/ActorAvatar';
import { useIssueCatalog } from '../issues/catalog';
import { DateChip, OptionsPicker, PropertyButton, type PickerOption } from '../issues/pickers';
import { Field, ProjectDialog } from '../projects/controls';
import { CheckDraftRow } from './CheckDraftRow';
import { ContractFields } from './ContractFields';
import { useGoalErrorText } from './GoalActionBits';
import { OwnerPicker } from './GoalBits';
import {
  type CheckDraft,
  checkInputOf,
  contractDraftValid,
  contractFields,
  emptyCheck,
  emptyContractDraft,
  filledChecks,
  type TeamGoal,
  verifierIssue,
} from './model';

export function CreateGoalDialog({
  open,
  onOpenChange,
  spaceId,
  goals,
  defaultParentId = '',
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  /** 上级目标的候选 */
  goals: TeamGoal[];
  defaultParentId?: string;
  onCreated: (goal: TeamGoal) => void;
}) {
  const { t } = useTranslation('teamGoals');
  const errorText = useGoalErrorText();
  const catalog = useIssueCatalog();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [owner, setOwner] = useState('');
  const [consultantId, setConsultantId] = useState('');
  const [more, setMore] = useState(false);
  const [contract, setContract] = useState(emptyContractDraft);
  const [checks, setChecks] = useState<CheckDraft[]>([]);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [parentId, setParentId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setDescription('');
    setOwner('');
    setConsultantId('');
    setMore(false);
    setContract(emptyContractDraft());
    setChecks([]);
    setDueDate(null);
    setParentId(defaultParentId);
    setError('');
  }, [open, defaultParentId]);

  const issue = verifierIssue(checks);
  const canCreate = !!title.trim() && !!owner && !issue && contractDraftValid(contract, { requireBudget: !parentId }) && !busy;
  const setCheck = (i: number, patch: Partial<CheckDraft>) => setChecks((list) => list.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const ownerEmployeeId = owner.startsWith('employee:') ? owner.slice('employee:'.length) : '';

  const consultantOptions: PickerOption[] = [
    { value: 'none', label: t('field.parentNone'), empty: true },
    ...catalog.employees
      .filter((e) => !e.archived_at)
      .map((e) => ({ value: e.id, label: e.name, icon: <ActorFace name={e.name} type="employee" id={e.id} /> })),
  ];
  const consultant = catalog.employees.find((e) => e.id === consultantId);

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
        parent_id: parentId || null,
        checks: filledChecks(checks).map(checkInputOf),
        ...contractFields(contract),
        consultant_id: consultantId || null,
      });
      onOpenChange(false);
      onCreated(goal);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const MoreIcon = more ? ChevronDown : ChevronRight;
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

      <Field label={t('contract.tokenBudget')} hint={parentId ? t('contract.tokenBudgetHint') : undefined}>
        <Input value={contract.tokenBudget} onChange={(tokenBudget) => setContract((d) => ({ ...d, tokenBudget }))} size="sm" type="number" min={1} ariaLabel={t('contract.tokenBudget')} placeholder="1000000" />
      </Field>

      <button type="button" aria-expanded={more} className="mb-3 flex items-center gap-1 text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)]" onClick={() => setMore((v) => !v)}>
        <MoreIcon size={14} aria-hidden />
        {t('create.moreFields')}
      </button>

      {more && (
        <div data-testid="goal-more-fields" className="border-l border-[var(--border-default)] pl-3">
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
              <p className="text-xs text-muted-foreground">{t('verifier.empty')}</p>
            )}
            {issue && <p className="mt-1 text-xs text-[var(--error-fg)]">{t('check.incomplete')}</p>}
          </div>

          <ContractFields draft={contract} onChange={(patch) => setContract((d) => ({ ...d, ...patch }))} ownerEmployeeId={ownerEmployeeId} showBudget={false} />

          <Field label={t('field.parent')}>
            <SelectField ariaLabel={t('field.parent')} className="w-full" value={parentId} onValueChange={setParentId}
              options={[
                { value: '', label: t('field.parentNone') },
                ...goals
                  .filter((g) => g.status !== 'achieved' && g.status !== 'cancelled')
                  .map((g) => ({ value: g.id, label: g.title })),
              ]} />
          </Field>
          <div className="mb-3" role="group" aria-label={t('field.consultant')}>
            <span className="mb-1 block text-xs text-muted-foreground">{t('field.consultant')}</span>
            <OptionsPicker
              ariaLabel={t('field.consultant')}
              options={consultantOptions}
              selected={[consultantId || 'none']}
              onSelect={(v) => setConsultantId(v === 'none' ? '' : v)}
              trigger={
                <PropertyButton
                  aria-label={t('field.consultant')}
                  icon={consultant ? <ActorAvatar name={consultant.name} type="employee" id={consultant.id} hoverCard /> : undefined}
                  label={consultant?.name}
                  placeholder={t('field.parentNone')}
                />
              }
            />
          </div>
        </div>
      )}
    </ProjectDialog>
  );
}
