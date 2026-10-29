/**
 * 委托单的可编辑字段（新建目标的折叠区和「改委托单」弹窗共用）：范围、约束、不许改的文件、额度上限、
 * 连续失败上限、员工自报停止条件、SSH 主机名单。
 */
import { Plus, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useQuery } from '@tanstack/react-query';

import { Input, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';

import { teamApi } from '../api';
import { useIssueCatalog } from '../issues/catalog';
import { OptionsPicker, PropertyButton, type PickerOption } from '../issues/pickers';
import { teamQueryClient } from '../query/client';
import { Field } from '../projects/controls';
import type { ContractDraft } from './model';

/** 已选项做成可删的小标签；有候选时多一个多选下拉，同时允许手输（回车加入）。 */
function ChipsInput({
  label,
  values,
  onChange,
  options,
  placeholder,
  hint,
}: {
  label: string;
  values: string[];
  onChange: (next: string[]) => void;
  options?: PickerOption[];
  placeholder?: string;
  hint?: string;
}) {
  const { t } = useTranslation('teamGoals');
  const [text, setText] = useState('');
  const add = () => {
    const v = text.trim();
    if (v && !values.includes(v)) onChange([...values, v]);
    setText('');
  };
  const toggle = (v: string) => onChange(values.includes(v) ? values.filter((x) => x !== v) : [...values, v]);
  return (
    <div className="mb-3" role="group" aria-label={label}>
      <span className="mb-1 block text-xs text-muted-foreground">{label}</span>
      {values.length > 0 && (
        <ul className="mb-1.5 flex flex-wrap gap-1.5">
          {values.map((v) => (
            <li key={v} className="flex items-center gap-1 rounded-full bg-[var(--surface-hover)] px-2 py-0.5 text-xs">
              <span className="font-mono">{options?.find((o) => o.value === v)?.label ?? v}</span>
              <button type="button" aria-label={t('contract.removeItem', { name: v })} className="text-[var(--text-tertiary)] hover:text-[var(--text-primary)]" onClick={() => toggle(v)}>
                <X size={11} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-2">
        {options && options.length > 0 && (
          <OptionsPicker
            ariaLabel={label}
            multiple
            options={options}
            selected={values}
            onSelect={toggle}
            trigger={<PropertyButton aria-label={`${label} · ${t('contract.pick')}`} icon={<Plus className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />} label={t('contract.pick')} placeholder={t('contract.pick')} />}
          />
        )}
        <Input
          value={text}
          onChange={setText}
          size="sm"
          mono
          className="min-w-0 flex-1"
          ariaLabel={`${label} · ${t('contract.addItem')}`}
          placeholder={placeholder ?? t('contract.addItemPlaceholder')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              add();
            }
          }}
          onBlur={add}
        />
      </div>
      {hint && <span className="mt-1 block text-xs text-muted-foreground">{hint}</span>}
    </div>
  );
}

export function ContractFields({
  draft,
  onChange,
  ownerEmployeeId,
}: {
  draft: ContractDraft;
  onChange: (patch: Partial<ContractDraft>) => void;
  /** 负责人是数字员工时，SSH 主机名单从它的 SSH 主机里选 */
  ownerEmployeeId: string;
}) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  const hostsQuery = useQuery(
    {
      queryKey: ['team', 'employee-ssh-hosts', ownerEmployeeId],
      queryFn: () => teamApi.get<Array<{ id: string; host: string; user?: string }>>(`/team/v1/employees/${ownerEmployeeId}/ssh-hosts`),
      enabled: !!ownerEmployeeId && draft.limitSsh,
      staleTime: 0,
    },
    teamQueryClient,
  );
  const hostOptions: PickerOption[] = (Array.isArray(hostsQuery.data) ? hostsQuery.data : []).map((h) => ({
    value: h.id,
    label: h.id,
    hint: `${h.user ? `${h.user}@` : ''}${h.host}`,
  }));
  const projectOptions: PickerOption[] = catalog.projects.map((p) => ({ value: p.id, label: p.title }));
  const toggleProject = (id: string) =>
    onChange({ scopeProjectIds: draft.scopeProjectIds.includes(id) ? draft.scopeProjectIds.filter((x) => x !== id) : [...draft.scopeProjectIds, id] });
  const projectLabel = draft.scopeProjectIds.map((id) => catalog.projects.find((p) => p.id === id)?.title ?? id).join('、');
  return (
    <>
      <Field label={t('contract.scope')} hint={t('contract.scopeHint')}>
        <Textarea value={draft.scope} onChange={(v) => onChange({ scope: v })} rows={2} aria-label={t('contract.scope')} />
      </Field>
      <div className="mb-3">
        <span className="mb-1 block text-xs text-muted-foreground">{t('contract.scopeProjects')}</span>
        <OptionsPicker
          ariaLabel={t('contract.scopeProjects')}
          multiple
          options={projectOptions}
          selected={draft.scopeProjectIds}
          onSelect={toggleProject}
          trigger={<PropertyButton aria-label={t('contract.scopeProjects')} label={projectLabel} placeholder={t('contract.scopeProjectsNone')} />}
        />
      </div>
      <Field label={t('contract.constraints')} hint={t('contract.constraintsHint')}>
        <Textarea value={draft.constraints} onChange={(v) => onChange({ constraints: v })} rows={2} aria-label={t('contract.constraints')} />
      </Field>
      <ChipsInput
        label={t('contract.protectedPaths')}
        values={draft.protectedPaths}
        onChange={(v) => onChange({ protectedPaths: v })}
        placeholder="ci/coverage.sh、tests/fixtures/"
        hint={t('contract.protectedPathsHint')}
      />
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('contract.tokenBudget')} hint={t('contract.tokenBudgetHint')}>
          <Input value={draft.tokenBudget} onChange={(v) => onChange({ tokenBudget: v })} size="sm" type="number" min={1} ariaLabel={t('contract.tokenBudget')} placeholder="1000000" />
        </Field>
        <Field label={t('contract.failLimit')} hint={t('contract.failLimitHint')}>
          <Input value={draft.failLimit} onChange={(v) => onChange({ failLimit: v })} size="sm" type="number" min={1} ariaLabel={t('contract.failLimit')} />
        </Field>
      </div>
      <Field label={t('contract.stopWhen')} hint={t('contract.stopWhenHint')}>
        <Textarea value={draft.stopWhen} onChange={(v) => onChange({ stopWhen: v })} rows={2} aria-label={t('contract.stopWhen')} />
      </Field>
      <div className="mb-3">
        <div className="flex items-center justify-between gap-3">
          <span>
            <span className="block text-sm">{t('contract.limitSsh')}</span>
            <span className="block text-xs text-muted-foreground">{t('contract.limitSshHint')}</span>
          </span>
          <Switch checked={draft.limitSsh} onCheckedChange={(v) => onChange({ limitSsh: v })} aria-label={t('contract.limitSsh')} />
        </div>
        {draft.limitSsh && (
          <div className="mt-2">
            <ChipsInput
              label={t('contract.sshHosts')}
              values={draft.sshHosts}
              onChange={(v) => onChange({ sshHosts: v })}
              options={hostOptions}
              placeholder={t('contract.sshHostPlaceholder')}
              hint={draft.sshHosts.length === 0 ? t('contract.sshNone') : undefined}
            />
          </div>
        )}
      </div>
    </>
  );
}
