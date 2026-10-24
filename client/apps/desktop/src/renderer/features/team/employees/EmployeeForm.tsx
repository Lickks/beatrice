/**
 * 数字员工配置表单（新建、编辑共用），以及详情页「设置」也用到的几个字段组件。
 * 照 Multica create-agent：名称、头像、描述、指令、对话开场建议、运行（这里是引擎 + 模型 + 思考强度）、Access。
 * 没有权限档：数字员工执行一律放行。
 */
import { Plus, Trash2, Upload } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

import { AVATAR_ICONS, EmployeeAvatar } from './EmployeeAvatar';
import {
  ENGINE_LABEL,
  ENGINES,
  MAX_CONCURRENT,
  MAX_STARTERS,
  MIN_CONCURRENT,
  employeeApi,
  type Access,
  type EmployeeDraft,
  type Engine,
  type ModelOption,
  type SpaceMember,
  type Starter,
} from './types';

/** 上传头像的上限：存成 data URL 放在配置里，别太大 */
const MAX_AVATAR_BYTES = 256 * 1024;

export const selectClass =
  'h-8 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-sm text-[var(--text-primary)] outline-none disabled:opacity-60';

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-[var(--text-secondary)]">{label}</span>
      {children}
      {hint && <span className="text-xs text-[var(--text-tertiary)]">{hint}</span>}
    </div>
  );
}

export function AvatarPicker({ value, name, onChange }: { value: string; name: string; onChange: (v: string) => void }) {
  const { t } = useTranslation('teamEmployees');
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const onFile = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) return setError(t('form.avatarNotImage'));
    if (file.size > MAX_AVATAR_BYTES) return setError(t('form.avatarTooLarge'));
    setError('');
    const reader = new FileReader();
    reader.onload = () => onChange(String(reader.result || ''));
    reader.readAsDataURL(file);
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <EmployeeAvatar avatar={value} name={name} size={36} />
      <span className="mx-1 h-6 w-px bg-[var(--border-default)]" />
      {Object.entries(AVATAR_ICONS).map(([key, Icon]) => (
        <button
          key={key}
          type="button"
          aria-label={key}
          aria-pressed={value === `icon:${key}`}
          onClick={() => onChange(`icon:${key}`)}
          className={cn(
            'flex size-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
            value === `icon:${key}` && 'bg-[var(--surface-chip)] text-[var(--text-primary)]',
          )}
        >
          <Icon size={15} strokeWidth={1.8} />
        </button>
      ))}
      <Button type="button" variant="secondary" size="xs" compact onClick={() => fileRef.current?.click()}>
        <Upload size={13} />
        {t('form.avatarUpload')}
      </Button>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="hidden"
        data-testid="avatar-file"
        onChange={(e) => onFile(e.target.files?.[0])}
      />
      {error && <span className="w-full text-xs text-[var(--error-fg)]">{error}</span>}
    </div>
  );
}

export function StartersEditor({ value, onChange }: { value: Starter[]; onChange: (v: Starter[]) => void }) {
  const { t } = useTranslation('teamEmployees');
  const set = (i: number, patch: Partial<Starter>) => onChange(value.map((s, j) => (i === j ? { ...s, ...patch } : s)));
  return (
    <div className="flex flex-col gap-2">
      {value.map((starter, i) => (
        <div key={i} className="flex items-start gap-2 rounded-md border border-[var(--border-default)] p-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Input
              size="sm"
              value={starter.label}
              onChange={(v) => set(i, { label: v })}
              placeholder={t('form.starterLabel')}
              ariaLabel={t('form.starterLabel')}
              maxLength={80}
            />
            <Textarea
              value={starter.prompt}
              onChange={(v) => set(i, { prompt: v })}
              placeholder={t('form.starterPrompt')}
              aria-label={t('form.starterPrompt')}
              rows={2}
            />
          </div>
          <Button
            type="button"
            variant="secondary"
            tone="quiet"
            size="xs"
            aria-label={t('form.starterRemove')}
            onClick={() => onChange(value.filter((_, j) => j !== i))}
          >
            <Trash2 size={13} />
          </Button>
        </div>
      ))}
      {value.length < MAX_STARTERS && (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          compact
          className="self-start"
          onClick={() => onChange([...value, { label: '', prompt: '' }])}
        >
          <Plus size={13} />
          {t('form.starterAdd')}
        </Button>
      )}
    </div>
  );
}

/** 引擎（必选）+ 模型（Server 模型目录）+ 思考强度。换引擎清掉模型和强度：模型按引擎分桶。 */
export function EngineModelFields({
  spaceId,
  employeeId,
  engine,
  model,
  effort,
  disabled,
  onChange,
}: {
  spaceId: string;
  employeeId?: string;
  engine: Engine | '';
  model: string;
  effort: string;
  disabled?: boolean;
  onChange: (patch: { engine?: Engine; model?: string; effort?: string }) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelError, setModelError] = useState('');
  useEffect(() => {
    if (!engine) return;
    let alive = true;
    setModelError('');
    employeeApi
      .models(spaceId, engine, employeeId)
      .then((catalog) => {
        if (!alive) return;
        setModels(catalog?.models ?? []);
        if (catalog?.error) setModelError(String(catalog.error));
      })
      .catch((e: Error) => alive && (setModels([]), setModelError(e.message)));
    return () => {
      alive = false;
    };
  }, [spaceId, employeeId, engine]);
  const efforts = models.find((m) => m.id === model)?.efforts ?? [];
  return (
    <div className="flex flex-col gap-3">
      <Field label={t('form.engine')}>
        <SegmentedControl<Engine>
          aria-label={t('form.engine')}
          value={engine || null}
          disabled={disabled}
          options={ENGINES.map((e) => ({ value: e, label: ENGINE_LABEL[e] }))}
          onValueChange={(e) => e !== engine && onChange({ engine: e, model: '', effort: '' })}
        />
      </Field>
      {engine && (
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('form.model')} hint={modelError || undefined}>
            <select
              aria-label={t('form.model')}
              className={selectClass}
              value={model}
              disabled={disabled}
              onChange={(e) => onChange({ model: e.target.value, effort: '' })}
            >
              <option value="">{t('form.modelDefault')}</option>
              {model && !models.some((m) => m.id === model) && <option value={model}>{model}</option>}
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.display_name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('form.effort')}>
            <select
              aria-label={t('form.effort')}
              className={selectClass}
              value={effort}
              disabled={disabled || !efforts.length}
              onChange={(e) => onChange({ effort: e.target.value })}
            >
              <option value="">{t('form.effortDefault')}</option>
              {effort && !efforts.includes(effort) && <option value={effort}>{effort}</option>}
              {efforts.map((e) => (
                <option key={e} value={e}>
                  {e}
                </option>
              ))}
            </select>
          </Field>
        </div>
      )}
    </div>
  );
}

/** Access 三档；指定成员时从团队空间真人成员里多选（所有者本来就能用，不列）。 */
export function AccessPicker({
  access,
  members,
  selected,
  ownerId,
  disabled,
  onChange,
}: {
  access: Access;
  members: SpaceMember[];
  selected: string[];
  ownerId?: string;
  disabled?: boolean;
  onChange: (patch: { access?: Access; access_members?: string[] }) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const candidates = members.filter((m) => m.kind !== 'ai' && m.user_id !== ownerId);
  const toggle = (id: string) =>
    onChange({ access_members: selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id] });
  return (
    <div className="flex flex-col gap-2">
      <SegmentedControl<Access>
        aria-label={t('form.access')}
        value={access}
        disabled={disabled}
        options={(['private', 'members', 'space'] as Access[]).map((a) => ({ value: a, label: t(`access.${a}`) }))}
        onValueChange={(a) => onChange({ access: a })}
      />
      <span className="text-xs text-[var(--text-tertiary)]">{t(`access.${access}Hint`)}</span>
      {access === 'members' && (
        <div className="flex max-h-40 flex-col overflow-auto rounded-md border border-[var(--border-default)]">
          {candidates.length === 0 && <span className="p-2 text-xs text-[var(--text-tertiary)]">{t('access.noMembers')}</span>}
          {candidates.map((m) => (
            <label key={m.user_id} className="flex cursor-pointer items-center gap-2 px-2 py-1.5 text-sm hover:bg-[var(--surface-hover)]">
              <input
                type="checkbox"
                checked={selected.includes(m.user_id)}
                disabled={disabled}
                onChange={() => toggle(m.user_id)}
              />
              <span className="truncate">{m.display_name || m.username}</span>
              <span className="truncate text-xs text-[var(--text-tertiary)]">{m.username}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

export function ConcurrencyInput({
  value,
  disabled,
  onChange,
}: {
  value: number;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <input
      type="number"
      aria-label={t('form.concurrency')}
      min={MIN_CONCURRENT}
      max={MAX_CONCURRENT}
      value={value}
      disabled={disabled}
      onChange={(e) => {
        const n = Math.round(Number(e.target.value));
        if (Number.isFinite(n)) onChange(Math.min(MAX_CONCURRENT, Math.max(MIN_CONCURRENT, n)));
      }}
      className={cn(selectClass, 'w-24')}
    />
  );
}

export function EmployeeForm({
  spaceId,
  employeeId,
  value,
  members,
  ownerId,
  accessLocked,
  onChange,
}: {
  spaceId: string;
  employeeId?: string;
  value: EmployeeDraft;
  members: SpaceMember[];
  ownerId?: string;
  /** 非所有者编辑时 Access 只读（照 Multica：Access 只有所有者能改） */
  accessLocked?: boolean;
  onChange: (patch: Partial<EmployeeDraft>) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <div className="flex flex-col gap-4">
      <Field label={t('form.name')}>
        <Input
          size="md"
          value={value.name}
          onChange={(v) => onChange({ name: v })}
          placeholder={t('form.namePlaceholder')}
          ariaLabel={t('form.name')}
          maxLength={128}
        />
      </Field>
      <Field label={t('form.avatar')}>
        <AvatarPicker value={value.avatar} name={value.name} onChange={(avatar) => onChange({ avatar })} />
      </Field>
      <Field label={t('form.description')} hint={t('form.descriptionHint')}>
        <Input
          size="md"
          value={value.description}
          onChange={(v) => onChange({ description: v })}
          ariaLabel={t('form.description')}
          maxLength={255}
        />
      </Field>
      <Field label={t('form.instructions')} hint={t('form.instructionsHint')}>
        <Textarea
          value={value.instructions}
          onChange={(v) => onChange({ instructions: v })}
          aria-label={t('form.instructions')}
          placeholder={t('form.instructionsPlaceholder')}
          rows={8}
          className="font-mono text-xs"
        />
      </Field>
      <Field label={t('form.starters')} hint={t('form.startersHint')}>
        <StartersEditor value={value.starters} onChange={(starters) => onChange({ starters })} />
      </Field>
      <EngineModelFields
        spaceId={spaceId}
        employeeId={employeeId}
        engine={value.engine}
        model={value.model}
        effort={value.effort}
        onChange={onChange}
      />
      <Field label={t('form.access')} hint={accessLocked ? t('access.ownerOnly') : undefined}>
        <AccessPicker
          access={value.access}
          members={members}
          selected={value.access_members}
          ownerId={ownerId}
          disabled={accessLocked}
          onChange={onChange}
        />
      </Field>
      <div className="flex flex-wrap items-center gap-6">
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={value.memory_enabled}
            onCheckedChange={(memory_enabled: boolean) => onChange({ memory_enabled })}
            aria-label={t('form.memory')}
          />
          {t('form.memory')}
        </label>
        <label className="flex items-center gap-2 text-sm">
          {t('form.concurrency')}
          <ConcurrencyInput value={value.max_concurrent} onChange={(max_concurrent) => onChange({ max_concurrent })} />
        </label>
      </div>
    </div>
  );
}
