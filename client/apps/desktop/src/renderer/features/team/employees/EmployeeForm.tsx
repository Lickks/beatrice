/**
 * 数字员工配置的字段组件（新建页、详情「设置」页签共用）。
 * 照 Multica create-agent：分区卡片（身份 / 行为与能力 / 运行 / 谁能用），每行左边名称、右边控件，窄了上下叠。
 * 新建时「行为与能力」里能直接勾团队空间的 skill（照 Multica skill-multi-select）。
 * 模型直接用 Solo 新建会话的模型选择器（Beatrice Server 目录，和 Solo 同一份），思考强度用 Solo 同一套档位名。
 * 没有权限档：数字员工执行一律放行。
 */
import { Check, Plus, Trash2, Upload } from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_HINT_CLASS, SETTINGS_ROW_LABEL_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { useAwbRemoteCatalog } from '@/hooks/useAwbRemoteCatalog';
import { cn } from '@/lib/utils';

import { useTeamResource, type TeamSkill } from '../skills/skills';
import { ACCESS_ICON, ACCESS_LEVELS } from './EmployeeBits';
import { AVATAR_ICONS, EmployeeAvatar } from './EmployeeAvatar';
import {
  ENGINE_LABEL,
  ENGINES,
  MAX_CONCURRENT,
  MAX_STARTERS,
  MIN_CONCURRENT,
  type Access,
  type EmployeeDraft,
  type Engine,
  type SpaceMember,
  type Starter,
} from './types';

/** 上传头像的上限：存成 data URL 放在配置里，别太大 */
const MAX_AVATAR_BYTES = 256 * 1024;

/** 单行、多行输入同一种 8px 圆角和半透明底，压在卡片上不发白 */
export const FIELD_CLASS = 'rounded-lg bg-[color-mix(in_srgb,var(--surface-elevated)_55%,transparent)]';

/** 分区：卡片外是标题和一句说明，卡片里一行一个字段 */
export function FormSection({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <div>
        <h2 className="text-14 font-medium text-[var(--settings-section-title)]">{title}</h2>
        {hint && <p className={SETTINGS_ROW_HINT_CLASS}>{hint}</p>}
      </div>
      <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>{children}</div>
    </section>
  );
}

/** 卡片里的一行：左边名称 + 说明，右边控件；`stack` 时控件另起一行占满（指令、开场建议这种大块）。 */
export function Field({
  label,
  hint,
  stack,
  children,
}: {
  label: string;
  hint?: ReactNode;
  stack?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cn('flex flex-col gap-2 px-4 py-3.5', !stack && 'sm:grid sm:grid-cols-[minmax(0,200px)_minmax(0,1fr)] sm:items-start sm:gap-4')}>
      <div className="flex min-w-0 flex-col gap-0.5 sm:pt-1.5">
        <span className={SETTINGS_ROW_LABEL_CLASS}>{label}</span>
        {hint && <span className={SETTINGS_ROW_HINT_CLASS}>{hint}</span>}
      </div>
      <div className="min-w-0">{children}</div>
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
    <div role="group" aria-label={t('form.avatar')} className="flex flex-wrap items-center gap-1.5">
      <EmployeeAvatar avatar={value} name={name || '?'} size={36} />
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
        <div key={i} className="flex items-start gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Input
              size="sm"
              value={starter.label}
              onChange={(v) => set(i, { label: v })}
              placeholder={t('form.starterLabel')}
              ariaLabel={t('form.starterLabel')}
              maxLength={80}
              inputClassName={FIELD_CLASS}
            />
            <Textarea
              value={starter.prompt}
              onChange={(v) => set(i, { prompt: v })}
              placeholder={t('form.starterPrompt')}
              aria-label={t('form.starterPrompt')}
              rows={2}
              className={FIELD_CLASS}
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

export function EngineSwitch({
  value,
  disabled,
  onChange,
}: {
  value: Engine;
  disabled?: boolean;
  onChange: (engine: Engine) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <SegmentedControl<Engine>
      aria-label={t('form.engine')}
      value={value}
      disabled={disabled}
      options={ENGINES.map((e) => ({ value: e, label: ENGINE_LABEL[e] }))}
      onValueChange={onChange}
    />
  );
}

/**
 * 引擎 + 模型 + 思考强度。模型目录是 Beatrice Server 给当前账号的那份（和 Solo 新建会话同一份，新建、编辑都一样）；
 * 换引擎清掉模型和强度（模型按引擎分桶），换模型清掉强度。
 */
export function EngineModelFields({
  engine,
  model,
  effort,
  disabled,
  onChange,
}: {
  engine: Engine;
  model: string;
  effort: string;
  disabled?: boolean;
  onChange: (patch: { engine?: Engine; model?: string; effort?: string }) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const { t: tc } = useTranslation();
  const catalog = useAwbRemoteCatalog(undefined, engine === 'codex' ? 'codex' : 'claude-code');
  const efforts = useMemo(
    () => catalog.capabilities?.availableModels.find((m) => m.id === model)?.efforts ?? [],
    [catalog.capabilities, model],
  );
  const effortOptions = [
    { value: '', label: t('form.effortDefault') },
    ...(effort && !efforts.includes(effort) ? [effort] : []).concat(efforts).map((e) => ({
      value: e,
      label: tc(`effortLevels.${e}`, { defaultValue: e }),
    })),
  ];
  return (
    <>
      <Field label={t('form.engine')}>
        <EngineSwitch value={engine} disabled={disabled} onChange={(e) => e !== engine && onChange({ engine: e, model: '', effort: '' })} />
      </Field>
      <Field label={t('form.model')} hint={catalog.error ? t('form.modelLoadFailed') : t('form.modelHint')}>
        <div className="max-w-[420px]">
          <ModelSelector
            modelId={model}
            effort=""
            vendorKey={engine === 'codex' ? 'codex' : 'cc'}
            providersOverride={catalog.providers}
            triggerVariant="field"
            popoverSide="bottom"
            configurationEnabled={false}
            disabled={disabled || catalog.loading}
            ariaContext={t('form.model')}
            unknownModelLabel={(id) => id}
            fallbackOption={{
              active: !model,
              label: t('form.modelDefault'),
              onSelect: () => onChange({ model: '', effort: '' }),
            }}
            onModelChange={(id) => {
              if (id !== model) onChange({ model: id, effort: '' });
            }}
            onEffortChange={() => undefined}
            onProviderChange={(_provider, id) => {
              if (id && id !== model) onChange({ model: id, effort: '' });
            }}
          />
        </div>
      </Field>
      <Field label={t('form.effort')} hint={model ? undefined : t('form.effortNeedsModel')}>
        <SegmentedControl<string>
          aria-label={t('form.effort')}
          value={effort}
          disabled={disabled || !model}
          options={effortOptions}
          onValueChange={(e) => onChange({ effort: e })}
        />
      </Field>
    </>
  );
}

/** Access 三档：带图标和说明的单选列表；指定成员时在下面勾人（所有者本来就能用，不列）。 */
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
      <div role="radiogroup" aria-label={t('form.access')} className="flex flex-col overflow-hidden rounded-lg border border-[var(--settings-theme-card-border)]">
        {ACCESS_LEVELS.map((a) => {
          const Icon = ACCESS_ICON[a];
          const on = access === a;
          return (
            <button
              key={a}
              type="button"
              role="radio"
              aria-checked={on}
              aria-labelledby={`access-${a}-label`}
              aria-describedby={`access-${a}-hint`}
              disabled={disabled}
              onClick={() => onChange({ access: a })}
              className={cn(
                'flex items-center gap-3 border-b border-[var(--settings-theme-card-border)] px-3 py-2.5 text-left last:border-b-0 disabled:cursor-not-allowed disabled:opacity-60',
                on ? 'bg-[var(--surface-hover)]' : 'enabled:hover:bg-[var(--surface-hover)]',
              )}
            >
              <span
                className={cn(
                  'flex size-4 shrink-0 items-center justify-center rounded-full border',
                  on ? 'border-[var(--text-primary)] bg-[var(--text-primary)] text-[var(--surface)]' : 'border-[var(--border-strong,var(--border-default))]',
                )}
                aria-hidden
              >
                {on && <Check size={10} strokeWidth={3} />}
              </span>
              <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]" aria-hidden>
                <Icon size={14} strokeWidth={1.8} />
              </span>
              <span className="flex min-w-0 flex-col">
                <span id={`access-${a}-label`} className="text-13 font-medium text-[var(--text-primary)]">
                  {t(`access.${a}`)}
                </span>
                <span id={`access-${a}-hint`} className="text-12 text-[var(--text-secondary)]">
                  {t(`access.${a}Hint`)}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {access === 'members' && (
        <div className="flex max-h-48 flex-col overflow-auto rounded-lg border border-[var(--settings-theme-card-border)]">
          {candidates.length === 0 && <span className="p-2 text-xs text-[var(--text-secondary)]">{t('access.noMembers')}</span>}
          {candidates.map((m) => (
            <label key={m.user_id} className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm hover:bg-[var(--surface-hover)]">
              <input
                type="checkbox"
                checked={selected.includes(m.user_id)}
                disabled={disabled}
                onChange={() => toggle(m.user_id)}
              />
              <span className="truncate">{m.display_name || m.username}</span>
              <span className="truncate text-xs text-[var(--text-secondary)]">{m.username}</span>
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
      className={cn(
        FIELD_CLASS,
        'h-8 w-24 border border-[var(--border-default)] px-3 text-13 outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-60',
      )}
    />
  );
}

/** 身份三项：头像、名称、描述（描述带计数）。 */
export function IdentityFields({
  value,
  disabled,
  onChange,
}: {
  value: Pick<EmployeeDraft, 'avatar' | 'name' | 'description'>;
  disabled?: boolean;
  onChange: (patch: Partial<EmployeeDraft>) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <>
      <Field label={t('form.avatar')}>
        <AvatarPicker value={value.avatar} name={value.name} onChange={(avatar) => onChange({ avatar })} />
      </Field>
      <Field label={t('form.name')}>
        <Input
          size="md"
          value={value.name}
          onChange={(v) => onChange({ name: v })}
          placeholder={t('form.namePlaceholder')}
          ariaLabel={t('form.name')}
          maxLength={128}
          disabled={disabled}
          inputClassName={FIELD_CLASS}
        />
      </Field>
      <Field label={t('form.description')} hint={t('form.descriptionHint')}>
        <Textarea
          value={value.description}
          onChange={(v) => onChange({ description: v })}
          aria-label={t('form.description')}
          placeholder={t('form.descriptionPlaceholder')}
          maxLength={255}
          rows={2}
          disabled={disabled}
          className={FIELD_CLASS}
        />
        <span className="mt-1 block text-right text-11 tabular-nums text-[var(--text-secondary)]">{value.description.length} / 255</span>
      </Field>
    </>
  );
}

/** 运行：引擎、模型、思考强度、并发、记忆。 */
export function RuntimeFields({
  value,
  disabled,
  onChange,
}: {
  value: Pick<EmployeeDraft, 'engine' | 'model' | 'effort' | 'max_concurrent' | 'memory_enabled'>;
  disabled?: boolean;
  onChange: (patch: Partial<EmployeeDraft>) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <>
      <EngineModelFields engine={value.engine} model={value.model} effort={value.effort} disabled={disabled} onChange={onChange} />
      <Field label={t('form.concurrency')} hint={t('settings.concurrencyHint')}>
        <ConcurrencyInput value={value.max_concurrent} disabled={disabled} onChange={(max_concurrent) => onChange({ max_concurrent })} />
      </Field>
      <Field label={t('form.memory')} hint={t('settings.memoryHint')}>
        <Switch
          checked={value.memory_enabled}
          disabled={disabled}
          onCheckedChange={(memory_enabled: boolean) => onChange({ memory_enabled })}
          aria-label={t('form.memory')}
        />
      </Field>
    </>
  );
}

/** 新建时挑团队空间的 skill：勾选列表，建好后在 Skills 页签还能改 */
export function SkillChecklist({
  spaceId,
  selected,
  onChange,
}: {
  spaceId: string;
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const { data, loading } = useTeamResource<TeamSkill[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/skills`, [], (type) =>
    type.startsWith('skill:'),
  );
  const skills = Array.isArray(data) ? data : [];
  if (!loading && skills.length === 0) return <p className="text-13 text-[var(--text-secondary)]">{t('form.skillsEmpty')}</p>;
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  return (
    <div role="group" aria-label={t('form.skills')} className="flex max-h-56 flex-col overflow-auto rounded-lg border border-[var(--settings-theme-card-border)]">
      {skills.map((s) => (
        <label key={s.id} className="flex cursor-pointer items-start gap-2 px-3 py-2 hover:bg-[var(--surface-hover)]">
          <input type="checkbox" className="mt-0.5" checked={selected.includes(s.id)} onChange={() => toggle(s.id)} />
          <span className="min-w-0">
            <span className="block truncate text-13 font-medium text-[var(--text-primary)]">{s.name}</span>
            {s.description && <span className="block truncate text-12 text-[var(--text-secondary)]">{s.description}</span>}
          </span>
        </label>
      ))}
    </div>
  );
}

/** 新建表单：身份 / 行为与能力 / 运行 / 谁能用四个分区。 */
export function EmployeeForm({
  spaceId,
  value,
  members,
  onChange,
}: {
  spaceId: string;
  value: EmployeeDraft;
  members: SpaceMember[];
  onChange: (patch: Partial<EmployeeDraft>) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <div className="flex flex-col gap-6">
      <FormSection title={t('form.sectionIdentity')} hint={t('form.sectionIdentityHint')}>
        <IdentityFields value={value} onChange={onChange} />
      </FormSection>
      <FormSection title={t('form.sectionBehavior')} hint={t('form.sectionBehaviorHint')}>
        <Field label={t('form.instructions')} hint={t('form.instructionsHint')} stack>
          <Textarea
            value={value.instructions}
            onChange={(v) => onChange({ instructions: v })}
            aria-label={t('form.instructions')}
            placeholder={t('form.instructionsPlaceholder')}
            rows={10}
            className={cn(FIELD_CLASS, 'text-15 leading-[1.6]')}
          />
        </Field>
        <Field label={t('form.skills')} hint={t('form.skillsHint')} stack>
          <SkillChecklist spaceId={spaceId} selected={value.skill_ids ?? []} onChange={(skill_ids) => onChange({ skill_ids })} />
        </Field>
        <Field label={t('form.starters')} hint={t('form.startersHint')} stack>
          <StartersEditor value={value.starters} onChange={(starters) => onChange({ starters })} />
        </Field>
      </FormSection>
      <FormSection title={t('form.sectionRuntime')}>
        <RuntimeFields value={value} onChange={onChange} />
      </FormSection>
      <FormSection title={t('form.access')}>
        <div className="px-4 py-3.5">
          <AccessPicker access={value.access} members={members} selected={value.access_members} onChange={onChange} />
        </div>
      </FormSection>
    </div>
  );
}
