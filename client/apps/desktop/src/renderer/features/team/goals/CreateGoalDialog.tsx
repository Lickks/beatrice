/**
 * 新建目标：标题、描述、关键结果（至少一条：名称、比较方式、目标值、当前值、单位）、负责人（数字员工或小队）、
 * 截止日期、上级目标、复盘间隔（默认每天，可关）、停滞阈值（默认 3）、开工前确认计划（默认开）。
 */
import { Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';

import { teamApi } from '../api';
import { DateChip } from '../issues/pickers';
import { Field, NativeSelect, ProjectDialog } from '../projects/controls';
import { OwnerPicker } from './GoalBits';
import { COMPARATOR_SIGN, COMPARATORS, type Comparator, DEFAULT_REVIEW_INTERVAL, REVIEW_INTERVALS, type TeamGoal } from './model';

interface KrDraft {
  name: string;
  comparator: Comparator;
  target: string;
  current: string;
  unit: string;
}

const emptyKr = (): KrDraft => ({ name: '', comparator: 'gte', target: '', current: '', unit: '' });
const num = (s: string) => (s.trim() === '' ? NaN : Number(s));

/** 关键结果都填了名称和目标值（当前值可空，空 = 0）。 */
export function krDraftsValid(krs: KrDraft[]): boolean {
  return krs.length > 0 && krs.every((k) => k.name.trim() && Number.isFinite(num(k.target)) && (k.current.trim() === '' || Number.isFinite(num(k.current))));
}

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
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [krs, setKrs] = useState<KrDraft[]>([emptyKr()]);
  const [owner, setOwner] = useState('');
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [parentId, setParentId] = useState('');
  const [interval, setInterval] = useState<number | null>(DEFAULT_REVIEW_INTERVAL);
  const [threshold, setThreshold] = useState('3');
  const [confirmPlan, setConfirmPlan] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setDescription('');
    setKrs([emptyKr()]);
    setOwner('');
    setDueDate(null);
    setParentId(defaultParentId);
    setInterval(DEFAULT_REVIEW_INTERVAL);
    setThreshold('3');
    setConfirmPlan(true);
    setError('');
  }, [open, defaultParentId]);

  const thresholdN = Number.parseInt(threshold, 10);
  const canCreate = !!title.trim() && !!owner && krDraftsValid(krs) && thresholdN >= 1 && !busy;
  const setKr = (i: number, patch: Partial<KrDraft>) => setKrs((list) => list.map((k, j) => (j === i ? { ...k, ...patch } : k)));

  const submit = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError('');
    const at = owner.indexOf(':');
    try {
      const goal = await teamApi.post<TeamGoal>(`/team/v1/spaces/${spaceId}/goals`, {
        title: title.trim(),
        description,
        key_results: krs.map((k) => ({
          name: k.name.trim(),
          comparator: k.comparator,
          target_value: num(k.target),
          current_value: k.current.trim() === '' ? 0 : num(k.current),
          unit: k.unit.trim(),
        })),
        owner_type: owner.slice(0, at),
        owner_id: owner.slice(at + 1),
        due_date: dueDate,
        parent_id: parentId || null,
        review_interval_seconds: interval,
        stall_threshold: thresholdN,
        require_plan_confirm: confirmPlan,
      });
      onOpenChange(false);
      onCreated(goal);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const cell = 'h-8 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-sm outline-none';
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
      <Field label={t('field.title')}>
        <Input value={title} onChange={setTitle} size="sm" ariaLabel={t('field.title')} placeholder={t('create.titlePlaceholder')} autoFocus />
      </Field>
      <Field label={t('field.description')} hint={t('create.descriptionHint')}>
        <Textarea value={description} onChange={setDescription} rows={3} aria-label={t('field.description')} />
      </Field>

      <div className="mb-3">
        <div className="mb-1 flex items-center justify-between">
          <span className="text-xs text-muted-foreground">{t('field.keyResults')}</span>
          <Button variant="secondary" size="xs" compact onClick={() => setKrs((list) => [...list, emptyKr()])}>
            <Plus size={12} /> {t('create.addKr')}
          </Button>
        </div>
        <ul className="space-y-1.5" aria-label={t('field.keyResults')}>
          {krs.map((k, i) => (
            <li key={i} className="flex items-center gap-1.5" aria-label={t('create.krRow', { n: i + 1 })}>
              <input className={`${cell} min-w-0 flex-1`} aria-label={t('kr.name')} placeholder={t('create.krNamePlaceholder')}
                value={k.name} onChange={(e) => setKr(i, { name: e.target.value })} />
              <select className={`${cell} w-14`} aria-label={t('kr.comparator')} value={k.comparator}
                onChange={(e) => setKr(i, { comparator: e.target.value as Comparator })}>
                {COMPARATORS.map((c) => <option key={c} value={c}>{COMPARATOR_SIGN[c]}</option>)}
              </select>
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
        <p className="mt-1 text-xs text-muted-foreground">{t('create.krHint')}</p>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          {t('field.owner')}
          <OwnerPicker value={owner} onChange={setOwner} />
        </span>
        <DateChip label={t('field.dueDate')} value={dueDate} onChange={setDueDate} />
      </div>

      <Field label={t('field.parent')}>
        <NativeSelect aria-label={t('field.parent')} value={parentId} onChange={(e) => setParentId(e.target.value)}>
          <option value="">{t('field.parentNone')}</option>
          {goals
            .filter((g) => g.status !== 'achieved' && g.status !== 'cancelled')
            .map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
        </NativeSelect>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('field.reviewInterval')} hint={t('create.reviewHint')}>
          <NativeSelect aria-label={t('field.reviewInterval')} value={String(interval)} onChange={(e) => setInterval(e.target.value === 'null' ? null : Number(e.target.value))}>
            {REVIEW_INTERVALS.map((s) => <option key={String(s)} value={String(s)}>{t(`interval.${s ?? 'off'}`)}</option>)}
          </NativeSelect>
        </Field>
        <Field label={t('field.stallThreshold')} hint={t('create.stallHint')}>
          <Input value={threshold} onChange={setThreshold} size="sm" type="number" min={1} ariaLabel={t('field.stallThreshold')} />
        </Field>
      </div>
      <div className="flex items-center justify-between gap-3">
        <span>
          <span className="block text-sm">{t('field.requirePlanConfirm')}</span>
          <span className="block text-xs text-muted-foreground">{t('create.planConfirmHint')}</span>
        </span>
        <Switch checked={confirmPlan} onCheckedChange={setConfirmPlan} aria-label={t('field.requirePlanConfirm')} />
      </div>
    </ProjectDialog>
  );
}
