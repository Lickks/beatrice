/**
 * 数字员工详情页各页签：概览（开场建议）、指令、MCP 配置、环境变量、SSH 主机、设置（「运行」在 EmployeeRuns，Skills 在 skills/EmployeeSkillsTab）。
 * 都放在 Solo 设置页那种卡片里，卡片头放标题、说明和「添加」，「保存」在卡片底部右侧；没改动时按不了，存好后按钮旁写 2 秒「已保存」。
 * 设置页签整页一个吸底保存条；「Skills 与 MCP」页签里按条管 MCP 的在 mcp/EmployeeMcpTab，McpCard 是它下面整段 JSON 的高级入口。
 * 报错只显示中文，服务端原文放 title。
 * 指令、MCP、设置有没保存的修改时通过 `onDirtyChange` 告诉详情页，离开前由详情页问「放弃修改 / 继续编辑」。
 */
import { Check, Eye, EyeOff, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { AwbRemoteHostsSection } from '@/components/settings/AwbRemoteHostsSection';
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_HINT_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

import { CardHead } from '../skills/EmployeeSkillsTab';
import {
  AccessPicker,
  FIELD_CLASS,
  Field,
  FormSection,
  IdentityFields,
  RuntimeFields,
  StartersEditor,
  employeeError,
  isNameTaken,
  type EmployeeError,
} from './EmployeeForm';
import {
  draftOf,
  draftPayload,
  employeeApi,
  employeeSshCall,
  type EmployeeDraft,
  type SpaceMember,
  type TeamEmployee,
} from './types';
import { sameName, useNameTaken } from './useEmployees';

export type DetailTab = 'overview' | 'work' | 'runs' | 'instructions' | 'skills' | 'env' | 'ssh' | 'settings' | 'history';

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
  error?: EmployeeError | null;
  note?: ReactNode;
  onSave: () => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <div className="flex items-center justify-end gap-3">
      {error ? (
        <p role="alert" className="min-w-0 flex-1 text-sm text-[var(--error-fg)]" title={error.raw || undefined}>
          {error.text}
        </p>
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
  const [error, setError] = useState<EmployeeError | null>(null);
  const [saved, markSaved] = useJustSaved();
  const dirty = Boolean(employee.can_manage) && text !== employee.instructions;
  useReportDirty(dirty, onDirtyChange);
  useEffect(() => setText(employee.instructions), [employee.instructions]);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await employeeApi.update(employee.id, { instructions: text }));
      markSaved();
    } catch (e) {
      setError(employeeError(t, e));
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
  const [error, setError] = useState<EmployeeError | null>(null);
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
      .catch((e) => setError(employeeError(t, e)));
  }, [employee.id, t]);
  const set = (i: number, patch: Partial<EnvRow>) => setRows((r) => (r ?? []).map((row, j) => (i === j ? { ...row, ...patch } : row)));
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const out = await employeeApi.putEnv(employee.id, asMap(rows ?? []));
      setRows(toRows(out.env));
      setSaved(JSON.stringify(out.env ?? {}));
      markSaved();
    } catch (e) {
      setError(employeeError(t, e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={TAB_BODY}>
      <section className={SETTINGS_CARD_CLASS} aria-label={t('tabs.env')}>
        <CardHead title={t('tabs.env')} hint={t('env.hint')}>
          {rows !== null && (
            <Button
              variant="secondary"
              size="sm"
              compact
              onClick={() => setRows((r) => [...(r ?? []), { key: '', value: '', shown: true }])}
            >
              <Plus size={14} />
              {t('env.add')}
            </Button>
          )}
        </CardHead>
        {rows === null && !error && <p className="px-4 pb-3.5 text-13 text-[var(--text-secondary)]">{t('common.loading')}</p>}
        {rows === null && error && (
          <p role="alert" className="px-4 pb-3.5 text-13 text-[var(--error-fg)]" title={error.raw || undefined}>
            {error.text}
          </p>
        )}
        {rows !== null && rows.length === 0 && <p className="px-4 pb-3.5 text-13 text-[var(--text-secondary)]">{t('env.empty')}</p>}
        {rows !== null && rows.length > 0 && (
          <div className="flex flex-col gap-2 border-t border-[var(--settings-theme-card-border)] px-4 py-3">
            {rows.map((row, i) => (
              <div key={i} className="flex items-center gap-2">
                <Input
                  size="sm"
                  mono
                  value={row.key}
                  onChange={(v) => set(i, { key: v })}
                  placeholder="GITLAB_TOKEN"
                  ariaLabel={t('env.key')}
                  className="w-56 min-w-0 shrink"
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
          </div>
        )}
        {rows !== null && (
          <div className="border-t border-[var(--settings-theme-card-border)] px-4 py-3">
            <SaveBar dirty={JSON.stringify(asMap(rows)) !== saved} busy={busy} saved={justSaved} error={error} onSave={() => void save()} />
          </div>
        )}
      </section>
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

/** 整段 JSON 的 MCP 配置（「Skills 与 MCP」页签最下面，按条增删改的列表之外的高级入口）：一张卡片、底部一个「保存」。看不到的人只显示「已配置」。 */
export function McpCard({
  employee,
  onSaved,
  onDirtyChange,
}: {
  employee: TeamEmployee;
  onSaved: (e: TeamEmployee) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const editable = Boolean(employee.can_manage) && !employee.archived_at && employee.mcp_config !== null;
  const stored = mcpText(employee);
  const [text, setText] = useState(stored);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<EmployeeError | null>(null);
  const [saved, markSaved] = useJustSaved();
  const dirty = editable && text !== stored;
  useReportDirty(dirty, onDirtyChange);
  useEffect(() => setText(stored), [stored]);
  const save = async () => {
    setError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    } catch {
      return setError({ text: t('settings.mcpInvalid'), raw: '' });
    }
    setBusy(true);
    try {
      onSaved(await employeeApi.update(employee.id, { mcp_config: parsed }));
      markSaved();
    } catch (e) {
      setError(employeeError(t, e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={SETTINGS_CARD_CLASS} aria-label={t('settings.mcp')}>
      <CardHead title={t('settings.mcp')} hint={t('settings.mcpHint')} />
      <div className="border-t border-[var(--settings-theme-card-border)] px-4 py-3">
        {employee.mcp_config === null ? (
          <p className="text-13 text-[var(--text-secondary)]">{employee.mcp_config_redacted ? t('settings.mcpRedacted') : t('detail.none')}</p>
        ) : (
          <Textarea
            value={text}
            onChange={setText}
            rows={8}
            disabled={!editable}
            className={cn(FIELD_CLASS, 'font-mono text-12')}
            aria-label={t('settings.mcp')}
          />
        )}
      </div>
      {editable && (
        <div className="border-t border-[var(--settings-theme-card-border)] px-4 py-3">
          <SaveBar dirty={dirty} busy={busy} saved={saved} error={error} onSave={() => void save()} />
        </div>
      )}
    </section>
  );
}

/** 「谁能用」算一项（指定成员以外的档不看名单） */
const accessKey = (d: EmployeeDraft) => JSON.stringify([d.access, d.access === 'members' ? [...d.access_members].sort() : []]);
/** 设置页签里除「谁能用」以外各算一项的字段 */
const SETTING_FIELDS = ['name', 'avatar', 'description', 'starters', 'engine', 'model', 'effort', 'max_concurrent', 'memory_enabled', 'allow_manage_employees'] as const;

/** 改了几项：每个字段算一项，「谁能用」（档 + 名单）合起来算一项 */
function changedCount(draft: EmployeeDraft, base: EmployeeDraft, withAccess: boolean): number {
  const n = SETTING_FIELDS.filter((k) => JSON.stringify(draft[k]) !== JSON.stringify(base[k])).length;
  return n + (withAccess && accessKey(draft) !== accessKey(base) ? 1 : 0);
}

/**
 * 设置：身份、运行（引擎 / 模型 / 思考强度 / 并发 / 记忆）、谁能用。整页只有一个保存：有改动时页底吸着一条
 * 「有 N 项改动未保存 · 保存」，一次存下全部改动（谁能用只有所有者能改，别人存时不带它）。改名重名时名称框标红、按不了保存。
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
  const accessEditable = editable && Boolean(employee.is_owner);
  const manageEditable = editable && Boolean(employee.is_space_admin);
  const [draft, setDraft] = useState<EmployeeDraft>(() => draftOf(employee));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<EmployeeError | null>(null);
  const [serverTaken, setServerTaken] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  // 对话空状态「自定义开场建议」带 `?focus=starters` 过来：滚到开场建议
  const startersRef = useRef<HTMLDivElement>(null);
  const [params] = useSearchParams();
  const focusStarters = params.get('focus') === 'starters';
  useEffect(() => {
    if (focusStarters) startersRef.current?.scrollIntoView({ block: 'center' });
  }, [focusStarters]);
  const nameTaken =
    useNameTaken(employee.space_id, draft.name, employee.id) || (!!serverTaken && sameName(serverTaken, draft.name));

  // 员工有了新版本（别的页签刚保存，或别处改了它）：只换掉没改过的字段，不冲掉还没保存的修改
  const prev = useRef(employee);
  useEffect(() => {
    const before = draftOf(prev.current) as unknown as Record<string, unknown>;
    const after = draftOf(employee) as unknown as Record<string, unknown>;
    prev.current = employee;
    setDraft((d) => {
      const cur = d as unknown as Record<string, unknown>;
      const next = { ...cur };
      for (const k of Object.keys(after)) if (JSON.stringify(cur[k]) === JSON.stringify(before[k])) next[k] = after[k];
      return next as unknown as EmployeeDraft;
    });
  }, [employee]);

  const patch = (p: Partial<EmployeeDraft>) => setDraft((d) => ({ ...d, ...p }));
  const changed = editable ? changedCount(draft, draftOf(employee), accessEditable) : 0;
  const dirty = changed > 0;
  const [saved, markSaved] = useJustSaved();
  useReportDirty(dirty, onDirtyChange);

  const save = async () => {
    setError(null);
    if (!draft.name.trim()) return setError({ text: t('create.needName'), raw: '' });
    const body = draftPayload(draft);
    delete body.instructions; // 指令在「指令」页签单独保存
    if (!accessEditable) {
      delete body.access;
      delete body.access_members;
    }
    if (!manageEditable) delete body.allow_manage_employees;
    setBusy(true);
    try {
      const next = await employeeApi.update(employee.id, body);
      setDraft(draftOf(next));
      onSaved(next);
      markSaved();
    } catch (e) {
      if (!isNameTaken(e)) {
        setError(employeeError(t, e));
      } else {
        setServerTaken(draft.name.trim());
        nameRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        nameRef.current?.focus({ preventScroll: true });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={TAB_BODY}>
      <FormSection title={t('form.sectionIdentity')}>
        <IdentityFields value={draft} disabled={!editable} nameTaken={editable && nameTaken} nameRef={nameRef} onChange={patch} />
        <div ref={startersRef}>
          <Field label={t('form.starters')} hint={t('form.startersHint')} stack>
            {editable ? (
              <StartersEditor value={draft.starters} onChange={(starters) => patch({ starters })} />
            ) : (
              <p className="text-13 text-[var(--text-secondary)]">
                {draft.starters.length ? draft.starters.map((s) => s.label).join(' · ') : t('detail.noStarters')}
              </p>
            )}
          </Field>
        </div>
      </FormSection>
      <FormSection title={t('form.sectionRuntime')}>
        <RuntimeFields value={draft} disabled={!editable} onChange={patch} />
        <Field
          label={t('settings.manageEmployees')}
          hint={employee.is_space_admin ? t('settings.manageEmployeesHint') : t('settings.manageEmployeesAdminOnly')}
        >
          <Switch
            checked={Boolean(draft.allow_manage_employees)}
            disabled={!manageEditable}
            onCheckedChange={(allow_manage_employees: boolean) => patch({ allow_manage_employees })}
            aria-label={t('settings.manageEmployees')}
          />
        </Field>
      </FormSection>
      <FormSection title={t('form.access')} hint={employee.is_owner ? t('access.sectionHint') : t('access.ownerOnly')}>
        <AccessPicker
          access={draft.access}
          members={members}
          selected={draft.access_members}
          ownerId={employee.owner_id}
          disabled={!accessEditable}
          onChange={patch}
        />
      </FormSection>
      {editable && (dirty || saved || error) && (
        <div className="sticky bottom-3 z-10 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2.5 shadow-lg">
          <SaveBar
            dirty={dirty && !nameTaken}
            busy={busy}
            saved={saved}
            error={error}
            note={
              nameTaken ? (
                <span className="text-[var(--error-fg)]">{t('settings.nameTaken')}</span>
              ) : dirty ? (
                t('settings.unsavedCount', { count: changed })
              ) : undefined
            }
            onSave={() => void save()}
          />
        </div>
      )}
    </div>
  );
}
