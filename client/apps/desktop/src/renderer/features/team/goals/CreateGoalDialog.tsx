/**
 * 新建目标：第一栏「要什么结果」（标题 + 描述）、交给谁、自主档位（三档，映射「确认计划 / 合并要批」两个布尔）；
 * 其余几栏默认折叠：委托单字段（范围、约束、不许改的文件、额度、失败上限、停止条件、SSH 主机）、截止日期、上级目标、
 * 复盘间隔、停滞阈值、完成条件（关键结果 + 检查）。选「计划要我确认」时完成条件可以一条不填，由负责人起草。
 */
import { ChevronDown, ChevronRight, Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';

import { teamApi } from '../api';
import { DateChip } from '../issues/pickers';
import { Field, ProjectDialog } from '../projects/controls';
import { CheckDraftRow } from './CheckDraftRow';
import { ContractFields } from './ContractFields';
import { useGoalErrorText } from './GoalActionBits';
import { OwnerPicker } from './GoalBits';
import {
  AUTONOMY_LEVELS,
  autonomyFlags,
  type Autonomy,
  type CheckDraft,
  checkInputOf,
  COMPARATOR_SIGN,
  COMPARATORS,
  contractDraftValid,
  contractFields,
  DEFAULT_REVIEW_INTERVAL,
  doneConditionIssue,
  emptyCheck,
  emptyContractDraft,
  emptyKr,
  filledChecks,
  filledKrs,
  type KrDraft,
  REVIEW_INTERVALS,
  type TeamGoal,
} from './model';

const num = (s: string) => (s.trim() === '' ? NaN : Number(s));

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
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [owner, setOwner] = useState('');
  const [autonomy, setAutonomy] = useState<Autonomy>('confirm_plan');
  const [more, setMore] = useState(false);
  const [contract, setContract] = useState(emptyContractDraft);
  const [krs, setKrs] = useState<KrDraft[]>([emptyKr()]);
  const [checks, setChecks] = useState<CheckDraft[]>([]);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [parentId, setParentId] = useState('');
  const [interval, setInterval] = useState<number | null>(DEFAULT_REVIEW_INTERVAL);
  const [threshold, setThreshold] = useState('3');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setDescription('');
    setOwner('');
    setAutonomy('confirm_plan');
    setMore(false);
    setContract(emptyContractDraft());
    setKrs([emptyKr()]);
    setChecks([]);
    setDueDate(null);
    setParentId(defaultParentId);
    setInterval(DEFAULT_REVIEW_INTERVAL);
    setThreshold('3');
    setError('');
  }, [open, defaultParentId]);

  const thresholdN = Number.parseInt(threshold, 10);
  const doneIssue = doneConditionIssue(autonomy, krs, checks);
  const canCreate = !!title.trim() && !!owner && !doneIssue && contractDraftValid(contract) && thresholdN >= 1 && !busy;
  const setKr = (i: number, patch: Partial<KrDraft>) => setKrs((list) => list.map((k, j) => (j === i ? { ...k, ...patch } : k)));
  const setCheck = (i: number, patch: Partial<CheckDraft>) => setChecks((list) => list.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const ownerEmployeeId = owner.startsWith('employee:') ? owner.slice('employee:'.length) : '';

  const submit = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError('');
    const at = owner.indexOf(':');
    try {
      const goal = await teamApi.post<TeamGoal>(`/team/v1/spaces/${spaceId}/goals`, {
        title: title.trim(),
        description,
        key_results: filledKrs(krs).map((k) => ({
          name: k.name.trim(),
          comparator: k.comparator,
          target_value: num(k.target),
          current_value: k.current.trim() === '' ? 0 : num(k.current),
          unit: k.unit.trim(),
        })),
        checks: filledChecks(checks).map(checkInputOf),
        ...contractFields(contract),
        ...autonomyFlags(autonomy),
        owner_type: owner.slice(0, at),
        owner_id: owner.slice(at + 1),
        due_date: dueDate,
        parent_id: parentId || null,
        review_interval_seconds: interval,
        stall_threshold: thresholdN,
      });
      onOpenChange(false);
      onCreated(goal);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const cell = 'h-8 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-sm outline-none';
  const MoreIcon = more ? ChevronDown : ChevronRight;
  return (
    <ProjectDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('create.title')}
      width={640}
      footer={
        <>
          {(error || doneIssue === 'required') && (
            <span className="mr-auto self-center text-xs text-[var(--error-fg)]">{error || t('create.doneRequired')}</span>
          )}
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
      <Field label={t('field.description')} hint={t('create.descriptionHint')}>
        <Textarea value={description} onChange={setDescription} rows={3} aria-label={t('field.description')} />
      </Field>

      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          {t('field.owner')}
          <OwnerPicker value={owner} onChange={setOwner} />
        </span>
      </div>

      <Field label={t('field.autonomy')} hint={t(`autonomy.${autonomy}Hint`)}>
        <SelectField ariaLabel={t('field.autonomy')} className="w-full" value={autonomy} onValueChange={setAutonomy}
          options={AUTONOMY_LEVELS.map((a) => ({ value: a, label: t(`autonomy.${a}`) }))} />
      </Field>

      <button type="button" aria-expanded={more} className="mb-3 flex items-center gap-1 text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)]" onClick={() => setMore((v) => !v)}>
        <MoreIcon size={14} aria-hidden />
        {t('create.moreFields')}
      </button>

      {more && (
        <div data-testid="goal-more-fields" className="border-l border-[var(--border-default)] pl-3">
          <ContractFields draft={contract} onChange={(patch) => setContract((d) => ({ ...d, ...patch }))} ownerEmployeeId={ownerEmployeeId} />

          <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1">
            <DateChip label={t('field.dueDate')} value={dueDate} onChange={setDueDate} />
          </div>
          <Field label={t('field.parent')}>
            <SelectField ariaLabel={t('field.parent')} className="w-full" value={parentId} onValueChange={setParentId}
              options={[
                { value: '', label: t('field.parentNone') },
                ...goals
                  .filter((g) => g.status !== 'achieved' && g.status !== 'cancelled')
                  .map((g) => ({ value: g.id, label: g.title })),
              ]} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('field.reviewInterval')} hint={t('create.reviewHint')}>
              <SelectField ariaLabel={t('field.reviewInterval')} className="w-full" value={String(interval)}
                onValueChange={(v) => setInterval(v === 'null' ? null : Number(v))}
                options={REVIEW_INTERVALS.map((s) => ({ value: String(s), label: t(`interval.${s ?? 'off'}`) }))} />
            </Field>
            <Field label={t('field.stallThreshold')} hint={t('create.stallHint')}>
              <Input value={threshold} onChange={setThreshold} size="sm" type="number" min={1} ariaLabel={t('field.stallThreshold')} />
            </Field>
          </div>

          <div className="mb-3">
            <div className="mb-1 flex items-center justify-between">
              <span className="text-xs text-muted-foreground">{t('detail.doneConditions')}</span>
              <span className="flex gap-1.5">
                <Button variant="secondary" size="xs" compact onClick={() => setKrs((list) => [...list, emptyKr()])}>
                  <Plus size={12} /> {t('create.addKr')}
                </Button>
                <Button variant="secondary" size="xs" compact onClick={() => setChecks((list) => [...list, emptyCheck()])}>
                  <Plus size={12} /> {t('create.addCheck')}
                </Button>
              </span>
            </div>
            <ul className="space-y-1.5" aria-label={t('field.keyResults')}>
              {krs.map((k, i) => (
                <li key={i} className="flex items-center gap-1.5" aria-label={t('create.krRow', { n: i + 1 })}>
                  <input className={`${cell} min-w-0 flex-1`} aria-label={t('kr.name')} placeholder={t('create.krNamePlaceholder')}
                    value={k.name} onChange={(e) => setKr(i, { name: e.target.value })} />
                  <SelectField size="sm" className="w-[72px]" ariaLabel={t('kr.comparator')} value={k.comparator}
                    onValueChange={(v) => setKr(i, { comparator: v })}
                    options={COMPARATORS.map((c) => ({ value: c, label: COMPARATOR_SIGN[c] }))} />
                  <input className={`${cell} w-20`} type="number" aria-label={t('kr.target')} placeholder={t('kr.target')}
                    value={k.target} onChange={(e) => setKr(i, { target: e.target.value })} />
                  <input className={`${cell} w-20`} type="number" aria-label={t('kr.current')} placeholder={t('kr.current')}
                    value={k.current} onChange={(e) => setKr(i, { current: e.target.value })} />
                  <input className={`${cell} w-16`} aria-label={t('kr.unit')} placeholder={t('kr.unit')}
                    value={k.unit} onChange={(e) => setKr(i, { unit: e.target.value })} />
                  <button type="button" aria-label={t('create.removeKr')} disabled={krs.length === 1}
                    className="text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-30"
                    onClick={() => setKrs((list) => list.filter((_, j) => j !== i))}>
                    <X size={14} />
                  </button>
                </li>
              ))}
            </ul>
            {checks.length > 0 && (
              <ul className="mt-2 space-y-2" aria-label={t('detail.checks')}>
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
            )}
            <p className="mt-1 text-xs text-muted-foreground">{t(autonomy === 'confirm_plan' ? 'create.doneHintDraft' : 'create.doneHintRequired')}</p>
          </div>
        </div>
      )}
    </ProjectDialog>
  );
}
