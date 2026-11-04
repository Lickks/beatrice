/**
 * 数字员工详情页各页签：概览（开场建议）、指令、MCP 的整段 JSON 弹窗、环境变量、SSH 主机、设置（运行列表在 EmployeeRuns，Skill 在 skills/EmployeeSkillsTab）。
 * 都放在 Solo 设置页那种卡片里，卡片头放标题、说明和「添加」，「保存」在卡片底部右侧；没改动时按不了，存好后按钮旁写 2 秒「已保存」。
 * 设置页签没有保存按钮，改完自动存（见 SettingsTab）；「能力 → MCP」里按条管 MCP 的在 mcp/EmployeeMcpTab，McpJsonDialog 是它「编辑 JSON」按钮打开的整段 JSON。
 * 报错只显示中文，服务端原文放 title。
 * 指令有没保存的修改，以及设置页签里存不了的修改，通过 `onDirtyChange` 告诉详情页，离开前由详情页问「放弃修改 / 继续编辑」。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Check, Eye, EyeOff, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { AwbRemoteHostsSection } from '@/components/settings/AwbRemoteHostsSection';
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_HINT_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

import { DialogHeader } from '../issues/DialogHeader';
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
import { useAutoSave } from './useAutoSave';
import { sameName, useNameTaken } from './useEmployees';

/** 详情页的一页：顶部页签「能力」「设置」下面再按左侧小导航分页 */
export type DetailTab = 'overview' | 'work' | 'instructions' | 'skills' | 'mcp' | 'workspace' | 'general' | 'env' | 'ssh' | 'history';

/** 页签正文：撑满详情页宽度，各页签同宽同卡片 */
export const TAB_BODY = 'flex w-full flex-col gap-5';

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
  // 远端值变了：本地没有未保存的改动（text 还是上次同步的值）才覆盖
  const synced = useRef(employee.instructions);
  useEffect(() => {
    setText((cur) => (cur === synced.current ? employee.instructions : cur));
    synced.current = employee.instructions;
  }, [employee.instructions]);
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
  const list = useRef<HTMLDivElement>(null);
  /** 点「添加变量」的次数：新行画出来后把光标放进它的变量名（浏览器顺带把它滚进视口） */
  const [addedAt, setAddedAt] = useState(0);
  useEffect(() => {
    if (addedAt === 0) return;
    const keys = list.current?.querySelectorAll<HTMLInputElement>('input[aria-label="' + t('env.key') + '"]');
    keys?.[keys.length - 1]?.focus();
  }, [addedAt]); // eslint-disable-line react-hooks/exhaustive-deps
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
              onClick={() => {
                setRows((r) => [...(r ?? []), { key: '', value: '', shown: true }]);
                setAddedAt((n) => n + 1);
              }}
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
          <div ref={list} className="flex flex-col gap-2 border-t border-[var(--settings-theme-card-border)] px-4 py-3">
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
/** 「MCP」页「编辑 JSON」：它自己的 MCP 整段 JSON，和列表按条改的是同一份；打开时取最新的值，关掉即丢弃没存的修改 */
export function McpJsonDialog({
  employee,
  open,
  onOpenChange,
  onSaved,
}: {
  employee: TeamEmployee;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (e: TeamEmployee) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const editable = Boolean(employee.can_manage) && !employee.archived_at;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<EmployeeError | null>(null);
  useEffect(() => {
    if (!open) return;
    setText(mcpText(employee));
    setError(null);
  }, [open]); // 只在打开时同步，编辑中远端变了不覆盖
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
      onOpenChange(false);
    } catch (e) {
      setError(employeeError(t, e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog.Root open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[88vh] w-[600px] max-w-[calc(100vw-32px)] flex-col"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={t('settings.mcp')} subtitle={t('settings.mcpHint')} />
          <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pb-5 pt-2">
            <Textarea
              value={text}
              onChange={setText}
              rows={14}
              disabled={!editable}
              className={cn(FIELD_CLASS, 'font-mono text-12')}
              aria-label={t('settings.mcp')}
            />
            {editable && <SaveBar dirty={text !== mcpText(employee)} busy={busy} error={error} onSave={() => void save()} />}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 设置页要存的字段：除指令（在「指令」页签单独存）外的整张表单；谁能用只有所有者能改，允许管理员工只有空间管理员能改 */
function settingsBody(draft: EmployeeDraft, accessEditable: boolean, manageEditable: boolean): string {
  const body = draftPayload(draft);
  delete body.instructions;
  if (!accessEditable) {
    delete body.access;
    delete body.access_members;
  }
  if (!manageEditable) delete body.allow_manage_employees;
  return JSON.stringify(body);
}

/**
 * 设置：身份、运行（引擎 / 模型 / 思考强度 / 并发 / 记忆）、谁能用。没有保存按钮，照 Multica 改完停手 0.65 秒自动存整张表单，
 * 离开输入框立刻存；页顶一行状态：保存中… / 已保存 / 报错。名称为空或重名时不存，名称框标红；这时离开页面或存失败时，
 * 由详情页问「放弃修改 / 继续编辑」，其余情况离开前会先把没存的补存。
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

  const patch = (p: Partial<EmployeeDraft>) => {
    setError(null);
    setDraft((d) => ({ ...d, ...p }));
  };
  const body = settingsBody(draft, accessEditable, manageEditable);
  const dirty = editable && body !== settingsBody(draftOf(employee), accessEditable, manageEditable);
  const valid = Boolean(draft.name.trim()) && !nameTaken && Boolean(draft.model);

  const { status, flush } = useAutoSave({
    value: body,
    savedValue: settingsBody(draftOf(employee), accessEditable, manageEditable),
    enabled: editable && valid,
    onSave: async (json) => {
      setError(null);
      try {
        onSaved(await employeeApi.update(employee.id, JSON.parse(json)));
      } catch (e) {
        if (!isNameTaken(e)) {
          setError(employeeError(t, e));
        } else {
          setServerTaken(draft.name.trim());
          nameRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
          nameRef.current?.focus({ preventScroll: true });
        }
        throw e;
      }
    },
  });
  // 名称不合格或存失败时，没存的修改交给详情页的离开确认；其余情况离开页签时补存
  useReportDirty(dirty && (!valid || status === 'error'), onDirtyChange);
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => () => flushRef.current(), []);

  return (
    <div className={TAB_BODY} onBlur={flush}>
      {editable && (
        <div className="flex min-h-5 items-center justify-end text-12 text-[var(--text-secondary)]" aria-live="polite">
          {error ? (
            <p role="alert" className="text-[var(--error-fg)]" title={error.raw || undefined}>
              {error.text}
            </p>
          ) : dirty && !valid ? (
            <span className="text-[var(--error-fg)]">{nameTaken ? t('settings.nameTaken') : !draft.name.trim() ? t('settings.needName') : t('settings.needModel')}</span>
          ) : status === 'saving' ? (
            <span role="status">{t('common.saving')}</span>
          ) : status === 'saved' ? (
            <span role="status" className="flex items-center gap-1">
              <Check size={13} />
              {t('common.saved')}
            </span>
          ) : null}
        </div>
      )}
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
    </div>
  );
}
