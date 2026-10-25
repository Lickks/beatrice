/**
 * 数字员工详情页各页签：概览（开场建议）、指令、环境变量、SSH 主机、设置（「运行」在 EmployeeRuns，Skills 在 skills/EmployeeSkillsTab）。
 * 都放在 Solo 设置页那种卡片里；能改的页签只有一个「保存」，没改动时按不了，存好后按钮旁写 2 秒「已保存」。
 * 指令、设置有没保存的修改时通过 `onDirtyChange` 告诉详情页，离开前由详情页问「放弃修改 / 继续编辑」。
 */
import { Check, Eye, EyeOff, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { AwbRemoteHostsSection } from '@/components/settings/AwbRemoteHostsSection';
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_HINT_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { AccessPicker, FIELD_CLASS, Field, FormSection, IdentityFields, RuntimeFields, StartersEditor } from './EmployeeForm';
import {
  draftOf,
  draftPayload,
  employeeApi,
  employeeSshCall,
  type EmployeeDraft,
  type SpaceMember,
  type TeamEmployee,
} from './types';

export type DetailTab = 'overview' | 'runs' | 'instructions' | 'skills' | 'env' | 'ssh' | 'settings';

/** 页签正文：各页签同一个最大宽度（详情页外层再套一次，「运行」「Skills」也一样宽） */
export const TAB_BODY = 'flex w-full max-w-5xl flex-col gap-5';

/** 存好后亮 2 秒「已保存」 */
function useJustSaved(): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const mark = () => {
    setOn(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOn(false), 2000);
  };
  return [on, mark];
}

/** 把「有没保存的修改」报给详情页；页签卸载时清掉 */
function useReportDirty(dirty: boolean, onDirtyChange?: (dirty: boolean) => void) {
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
}

/** 卡片底部的操作行：说明 / 报错在左，「已保存」和实心主按钮在最右 */
function SaveBar({
  dirty,
  busy,
  saved,
  error,
  note,
  onSave,
}: {
  dirty: boolean;
  busy: boolean;
  saved?: boolean;
  error?: string;
  note?: ReactNode;
  onSave: () => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <div className="flex items-center justify-end gap-3">
      {error ? (
        <p className="min-w-0 flex-1 text-sm text-[var(--error-fg)]">{error}</p>
      ) : (
        <span className="min-w-0 flex-1 text-12 text-[var(--text-secondary)]">{note}</span>
      )}
      {saved && !dirty && (
        <span role="status" className="flex items-center gap-1 text-12 text-[var(--text-secondary)]">
          <Check size={13} />
          {t('common.saved')}
        </span>
      )}
      <Button variant="cta" size="md" compact onClick={onSave} disabled={!dirty || busy} loading={busy}>
        {t('common.save')}
      </Button>
    </div>
  );
}

/** 单个换行也换行显示（Markdown 默认会把它当空格） */
const keepLineBreaks = (text: string) => text.replace(/([^\n])\n(?=[^\n])/g, '$1  \n');

export function StartersCard({ employee }: { employee: TeamEmployee }) {
  const { t } = useTranslation('teamEmployees');
  if (employee.starters.length === 0) return null;
  return (
    <section className={SETTINGS_CARD_CLASS} aria-label={t('form.starters')}>
      <h2 className="px-4 pb-2 pt-3.5 text-14 font-medium text-[var(--settings-section-title)]">{t('form.starters')}</h2>
      <ul className="divide-y divide-[var(--settings-theme-card-border)] border-t border-[var(--settings-theme-card-border)]">
        {employee.starters.map((s, i) => (
          <li key={i} className="px-4 py-2.5">
            <div className="text-13 font-medium text-[var(--text-primary)]">{s.label}</div>
            <div className="text-12 text-[var(--text-secondary)]">{s.prompt}</div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 指令：能管理的人直接在大框里改，一个「保存」；其他人看按 Markdown 渲染、保留换行的正文。 */
export function InstructionsTab({
  employee,
  onSaved,
  onDirtyChange,
}: {
  employee: TeamEmployee;
  onSaved: (e: TeamEmployee) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const [text, setText] = useState(employee.instructions);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, markSaved] = useJustSaved();
  const dirty = Boolean(employee.can_manage) && text !== employee.instructions;
  useReportDirty(dirty, onDirtyChange);
  useEffect(() => setText(employee.instructions), [employee.instructions]);
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      onSaved(await employeeApi.update(employee.id, { instructions: text }));
      markSaved();
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };
  if (!employee.can_manage) {
    return (
      <div className={TAB_BODY}>
        <section className={cn(SETTINGS_CARD_CLASS, 'px-4 py-3.5')} aria-label={t('form.instructions')}>
          {employee.instructions ? (
            <div className="text-15 leading-[1.6]">
              <MarkdownRenderer content={keepLineBreaks(employee.instructions)} workingDir="" allowPrivilegedLinks={false} />
            </div>
          ) : (
            <p className="text-13 text-[var(--text-secondary)]">{t('detail.noInstructions')}</p>
          )}
        </section>
      </div>
    );
  }
  return (
    <div className={TAB_BODY}>
      <section className={cn(SETTINGS_CARD_CLASS, 'gap-3 px-4 py-3.5')} aria-label={t('form.instructions')}>
        <div>
          <h2 className="text-14 font-medium text-[var(--settings-section-title)]">{t('form.instructions')}</h2>
          <p className={SETTINGS_ROW_HINT_CLASS}>{t('form.instructionsHint')}</p>
        </div>
        <Textarea
          value={text}
          onChange={setText}
          rows={18}
          aria-label={t('form.instructions')}
          placeholder={t('form.instructionsPlaceholder')}
          className={cn(FIELD_CLASS, 'min-h-[320px] resize-y text-15 leading-[1.6]')}
        />
        <SaveBar dirty={dirty} busy={busy} saved={saved} error={error} note={t('instructions.markdownNote')} onSave={() => void save()} />
      </section>
    </div>
  );
}

interface EnvRow {
  key: string;
  value: string;
  shown: boolean;
}

export function EnvTab({ employee }: { employee: TeamEmployee }) {
  const { t } = useTranslation('teamEmployees');
  const [rows, setRows] = useState<EnvRow[] | null>(null);
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [justSaved, markSaved] = useJustSaved();
  const toRows = (env: Record<string, string> | undefined) => Object.entries(env ?? {}).map(([key, value]) => ({ key, value, shown: false }));
  const asMap = (list: EnvRow[]) => Object.fromEntries(list.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value]));
  useEffect(() => {
    employeeApi
      .getEnv(employee.id)
      .then(({ env }) => {
        setRows(toRows(env));
        setSaved(JSON.stringify(env ?? {}));
      })
      .catch((e) => setError(decodeTeamError(e).message));
  }, [employee.id]);
  const set = (i: number, patch: Partial<EnvRow>) => setRows((r) => (r ?? []).map((row, j) => (i === j ? { ...row, ...patch } : row)));
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const out = await employeeApi.putEnv(employee.id, asMap(rows ?? []));
      setRows(toRows(out.env));
      setSaved(JSON.stringify(out.env ?? {}));
      markSaved();
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={TAB_BODY}>
      <p className={SETTINGS_ROW_HINT_CLASS}>{t('env.hint')}</p>
      <section className={cn(SETTINGS_CARD_CLASS, 'flex flex-col gap-2 px-4 py-3.5')} aria-label={t('tabs.env')}>
        {rows === null && !error && <p className="text-13 text-[var(--text-secondary)]">{t('common.loading')}</p>}
        {rows !== null && rows.length === 0 && <p className="text-13 text-[var(--text-secondary)]">{t('env.empty')}</p>}
        {(rows ?? []).map((row, i) => (
          <div key={i} className="flex items-center gap-2">
            <Input
              size="sm"
              mono
              value={row.key}
              onChange={(v) => set(i, { key: v })}
              placeholder="GITLAB_TOKEN"
              ariaLabel={t('env.key')}
              className="w-56"
              inputClassName={FIELD_CLASS}
            />
            <Input
              size="sm"
              mono
              type={row.shown ? 'text' : 'password'}
              value={row.value}
              onChange={(v) => set(i, { value: v })}
              ariaLabel={t('env.value')}
              className="min-w-0 flex-1"
              inputClassName={FIELD_CLASS}
            />
            <Button
              variant="secondary"
              tone="quiet"
              size="xs"
              aria-label={row.shown ? t('env.hide') : t('env.show')}
              onClick={() => set(i, { shown: !row.shown })}
            >
              {row.shown ? <EyeOff size={13} /> : <Eye size={13} />}
            </Button>
            <Button
              variant="secondary"
              tone="quiet"
              size="xs"
              aria-label={t('env.remove')}
              onClick={() => setRows((r) => (r ?? []).filter((_, j) => j !== i))}
            >
              <Trash2 size={13} />
            </Button>
          </div>
        ))}
        {rows !== null && (
          <Button
            variant="secondary"
            size="sm"
            compact
            className="self-start"
            onClick={() => setRows((r) => [...(r ?? []), { key: '', value: '', shown: true }])}
          >
            <Plus size={13} />
            {t('env.add')}
          </Button>
        )}
      </section>
      {rows !== null && (
        <SaveBar dirty={JSON.stringify(asMap(rows)) !== saved} busy={busy} saved={justSaved} error={error} onSave={() => void save()} />
      )}
      {rows === null && error && <p className="text-sm text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}

export function SshTab({ employee }: { employee: TeamEmployee }) {
  const { t } = useTranslation('teamEmployees');
  const call = useMemo(() => employeeSshCall(employee.id), [employee.id]);
  return (
    <div className={TAB_BODY}>
      <p className={SETTINGS_ROW_HINT_CLASS}>{t('ssh.hint')}</p>
      <AwbRemoteHostsSection call={call} allowBrowse={false} />
    </div>
  );
}

const mcpText = (e: TeamEmployee) => (e.mcp_config ? JSON.stringify(e.mcp_config, null, 2) : '{}');

/**
 * 设置：身份、运行（引擎 / 模型 / 思考强度 / 并发 / 记忆）、Access、MCP 分组，底部一个「保存」管整页。
 * Access 只有所有者能改；MCP 对看不到的人只显示「已配置」。
 */
export function SettingsTab({
  employee,
  members,
  onSaved,
  onDirtyChange,
}: {
  employee: TeamEmployee;
  members: SpaceMember[];
  onSaved: (e: TeamEmployee) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const editable = Boolean(employee.can_manage) && !employee.archived_at;
  const [draft, setDraft] = useState<EmployeeDraft>(() => draftOf(employee));
  const [mcp, setMcp] = useState(() => mcpText(employee));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    setDraft(draftOf(employee));
    setMcp(mcpText(employee));
  }, [employee]);
  const patch = (p: Partial<EmployeeDraft>) => setDraft((d) => ({ ...d, ...p }));
  const dirty = editable && (JSON.stringify(draft) !== JSON.stringify(draftOf(employee)) || mcp !== mcpText(employee));
  const [saved, markSaved] = useJustSaved();
  useReportDirty(dirty, onDirtyChange);

  const save = async () => {
    setError('');
    if (!draft.name.trim()) return setError(t('create.needName'));
    const body = draftPayload(draft);
    delete body.instructions; // 指令在「指令」页签单独保存
    if (!employee.is_owner) {
      // Access 只有所有者能改；管理员保存时不带这两项
      delete body.access;
      delete body.access_members;
    }
    if (employee.mcp_config !== null) {
      try {
        const parsed = JSON.parse(mcp || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        body.mcp_config = parsed;
      } catch {
        setError(t('settings.mcpInvalid'));
        return;
      }
    }
    setBusy(true);
    try {
      onSaved(await employeeApi.update(employee.id, body));
      markSaved();
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={TAB_BODY}>
      <FormSection title={t('form.sectionIdentity')}>
        <IdentityFields value={draft} disabled={!editable} onChange={patch} />
        <Field label={t('form.starters')} hint={t('form.startersHint')} stack>
          {editable ? (
            <StartersEditor value={draft.starters} onChange={(starters) => patch({ starters })} />
          ) : (
            <p className="text-13 text-[var(--text-secondary)]">
              {draft.starters.length ? draft.starters.map((s) => s.label).join(' · ') : t('detail.noStarters')}
            </p>
          )}
        </Field>
      </FormSection>
      <FormSection title={t('form.sectionRuntime')}>
        <RuntimeFields value={draft} disabled={!editable} onChange={patch} />
      </FormSection>
      <FormSection title={t('form.access')} hint={employee.is_owner ? undefined : t('access.ownerOnly')}>
        <div className="px-4 py-3.5">
          <AccessPicker
            access={draft.access}
            members={members}
            selected={draft.access_members}
            ownerId={employee.owner_id}
            disabled={!employee.is_owner || !editable}
            onChange={patch}
          />
        </div>
      </FormSection>
      <FormSection title={t('settings.mcp')} hint={t('settings.mcpHint')}>
        <div className="px-4 py-3.5">
          {employee.mcp_config === null ? (
            <p className="text-13 text-[var(--text-secondary)]">
              {employee.mcp_config_redacted ? t('settings.mcpRedacted') : t('detail.none')}
            </p>
          ) : (
            <Textarea
              value={mcp}
              onChange={setMcp}
              rows={8}
              disabled={!editable}
              className={cn(FIELD_CLASS, 'font-mono text-12')}
              aria-label={t('settings.mcp')}
            />
          )}
        </div>
      </FormSection>
      {editable && (
        <SaveBar dirty={dirty} busy={busy} saved={saved} error={error} note={dirty ? t('settings.unsaved') : undefined} onSave={() => void save()} />
      )}
    </div>
  );
}
