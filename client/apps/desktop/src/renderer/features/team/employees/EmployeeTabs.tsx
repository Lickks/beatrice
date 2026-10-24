/** 数字员工详情页各页签：概览、指令、Skills、环境变量、SSH 主机、设置。 */
import { Eye, EyeOff, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { AwbRemoteHostsSection } from '@/components/settings/AwbRemoteHostsSection';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';

import { decodeTeamError } from '../api';
import { teamPath } from '../nav';
import { AccessBadge, WorkloadBadge } from './EmployeeBits';
import { AccessPicker, ConcurrencyInput, Field } from './EmployeeForm';
import {
  ENGINE_LABEL,
  employeeApi,
  employeeSshCall,
  type Access,
  type EmployeeRun,
  type SpaceMember,
  type TeamEmployee,
  workloadOf,
} from './types';

export type DetailTab = 'overview' | 'instructions' | 'skills' | 'env' | 'ssh' | 'settings';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-xs font-medium text-[var(--text-secondary)]">{title}</h3>
      {children}
    </section>
  );
}

const fail = (e: unknown) => toast.error(decodeTeamError(e).message);

export function OverviewTab({
  employee,
  spaceId,
  activeRuns,
  members,
}: {
  employee: TeamEmployee;
  spaceId: string;
  activeRuns: EmployeeRun[];
  members: SpaceMember[];
}) {
  const { t } = useTranslation('teamEmployees');
  const navigate = useNavigate();
  const [runs, setRuns] = useState<EmployeeRun[]>([]);
  useEffect(() => {
    employeeApi
      .runs(spaceId, employee.id)
      .then((list) => setRuns(Array.isArray(list) ? list : []))
      .catch(() => setRuns([]));
  }, [spaceId, employee.id, activeRuns]);
  const names = useMemo(() => new Map(members.map((m) => [m.user_id, m.display_name || m.username])), [members]);
  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <Section title={t('detail.description')}>
        <p className="text-sm text-[var(--text-primary)]">{employee.description || t('detail.none')}</p>
      </Section>
      <Section title={t('form.starters')}>
        {employee.starters.length === 0 ? (
          <p className="text-sm text-[var(--text-tertiary)]">{t('detail.noStarters')}</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {employee.starters.map((s, i) => (
              <li key={i} className="rounded-md border border-[var(--border-default)] px-3 py-2">
                <div className="text-sm font-medium">{s.label}</div>
                <div className="text-xs text-[var(--text-tertiary)]">{s.prompt}</div>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title={t('detail.runtime')}>
        <p className="text-sm">
          {ENGINE_LABEL[employee.engine]} · {employee.model || t('form.modelDefault')}
          {employee.effort && ` · ${employee.effort}`}
        </p>
      </Section>
      <Section title={t('form.access')}>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <AccessBadge access={employee.access} />
          {employee.access === 'members' &&
            employee.access_members.map((id) => (
              <span key={id} className="rounded bg-[var(--surface-chip)] px-1.5 py-0.5 text-xs">
                {names.get(id) ?? id}
              </span>
            ))}
        </div>
      </Section>
      <Section title={t('columns.workload')}>
        <WorkloadBadge {...workloadOf(activeRuns, employee.id)} />
      </Section>
      <Section title={t('detail.recentRuns')}>
        {runs.length === 0 ? (
          <p className="text-sm text-[var(--text-tertiary)]">{t('detail.noRuns')}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-[var(--border-default)] rounded-md border border-[var(--border-default)]">
            {runs.map((run) => (
              <li key={run.id}>
                <button
                  type="button"
                  disabled={!run.issue_id}
                  onClick={() => run.issue_id && navigate(teamPath(spaceId, `issues/${run.issue_id}`))}
                  className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm enabled:hover:bg-[var(--surface-hover)]"
                >
                  <span className="w-24 shrink-0 text-xs text-[var(--text-secondary)]">{t(`runStatus.${run.status}`, run.status)}</span>
                  <span className="min-w-0 flex-1 truncate">{run.trigger_summary || t(`runKind.${run.kind}`, run.kind)}</span>
                  <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{new Date(run.created_at).toLocaleString()}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

export function InstructionsTab({ employee, onSaved }: { employee: TeamEmployee; onSaved: (e: TeamEmployee) => void }) {
  const { t } = useTranslation('teamEmployees');
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(employee.instructions);
  const [busy, setBusy] = useState(false);
  useEffect(() => setText(employee.instructions), [employee.instructions]);
  const save = async () => {
    setBusy(true);
    try {
      onSaved(await employeeApi.update(employee.id, { instructions: text }));
      setEditing(false);
      toast.success(t('common.saved'));
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex max-w-3xl flex-col gap-3">
      <p className="text-xs text-[var(--text-tertiary)]">{t('form.instructionsHint')}</p>
      {editing ? (
        <>
          <Textarea value={text} onChange={setText} rows={18} className="font-mono text-xs" aria-label={t('form.instructions')} />
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void save()} loading={busy}>
              {t('common.save')}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => (setEditing(false), setText(employee.instructions))}>
              {t('common.cancel')}
            </Button>
          </div>
        </>
      ) : (
        <>
          {employee.instructions ? (
            <div className="rounded-md border border-[var(--border-default)] p-3 text-sm">
              <MarkdownRenderer content={employee.instructions} workingDir="" />
            </div>
          ) : (
            <p className="text-sm text-[var(--text-tertiary)]">{t('detail.noInstructions')}</p>
          )}
          {employee.can_manage && (
            <Button size="sm" variant="secondary" className="self-start" onClick={() => setEditing(true)}>
              {t('actions.edit')}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

/** Skills 的挂载 / 卸载接口由第 12 项提供；这里先只读列出已挂的。 */
export function SkillsTab({ employee }: { employee: TeamEmployee }) {
  const { t } = useTranslation('teamEmployees');
  return (
    <div className="flex max-w-3xl flex-col gap-2">
      {employee.skills.length === 0 ? (
        <p className="text-sm text-[var(--text-tertiary)]">{t('detail.noSkills')}</p>
      ) : (
        employee.skills.map((s) => (
          <div key={s.id} className="flex items-center gap-3 rounded-md border border-[var(--border-default)] px-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{s.name}</div>
              {s.description && <div className="truncate text-xs text-[var(--text-tertiary)]">{s.description}</div>}
            </div>
            <Switch checked={s.enabled} disabled aria-label={t('detail.skillEnabled', { name: s.name })} />
          </div>
        ))
      )}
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    employeeApi
      .getEnv(employee.id)
      .then(({ env }) => setRows(Object.entries(env ?? {}).map(([key, value]) => ({ key, value, shown: false }))))
      .catch((e) => setError(decodeTeamError(e).message));
  }, [employee.id]);
  const set = (i: number, patch: Partial<EnvRow>) => setRows((r) => (r ?? []).map((row, j) => (i === j ? { ...row, ...patch } : row)));
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const env = Object.fromEntries((rows ?? []).filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value]));
      const out = await employeeApi.putEnv(employee.id, env);
      setRows(Object.entries(out.env ?? {}).map(([key, value]) => ({ key, value, shown: false })));
      toast.success(t('common.saved'));
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex max-w-3xl flex-col gap-3">
      <p className="text-xs text-[var(--text-tertiary)]">{t('env.hint')}</p>
      {rows === null && !error && <p className="text-sm text-[var(--text-tertiary)]">{t('common.loading')}</p>}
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
          />
          <Input
            size="sm"
            mono
            type={row.shown ? 'text' : 'password'}
            value={row.value}
            onChange={(v) => set(i, { value: v })}
            ariaLabel={t('env.value')}
            className="min-w-0 flex-1"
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
        <div className="flex gap-2">
          <Button
            variant="secondary"
            size="sm"
            compact
            onClick={() => setRows((r) => [...(r ?? []), { key: '', value: '', shown: true }])}
          >
            <Plus size={13} />
            {t('env.add')}
          </Button>
          <Button size="sm" onClick={() => void save()} loading={busy}>
            {t('common.save')}
          </Button>
        </div>
      )}
      {error && <p className="text-sm text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}

export function SshTab({ employee }: { employee: TeamEmployee }) {
  const { t } = useTranslation('teamEmployees');
  const call = useMemo(() => employeeSshCall(employee.id), [employee.id]);
  return (
    <div className="flex max-w-3xl flex-col gap-3">
      <p className="text-xs text-[var(--text-tertiary)]">{t('ssh.hint')}</p>
      <AwbRemoteHostsSection call={call} allowBrowse={false} />
    </div>
  );
}

export function SettingsTab({
  employee,
  members,
  onSaved,
}: {
  employee: TeamEmployee;
  members: SpaceMember[];
  onSaved: (e: TeamEmployee) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const editable = Boolean(employee.can_manage);
  const [access, setAccess] = useState<Access>(employee.access);
  const [accessMembers, setAccessMembers] = useState<string[]>(employee.access_members);
  const [memory, setMemory] = useState(employee.memory_enabled);
  const [concurrency, setConcurrency] = useState(employee.max_concurrent);
  const [mcp, setMcp] = useState(employee.mcp_config ? JSON.stringify(employee.mcp_config, null, 2) : '{}');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    setAccess(employee.access);
    setAccessMembers(employee.access_members);
    setMemory(employee.memory_enabled);
    setConcurrency(employee.max_concurrent);
    setMcp(employee.mcp_config ? JSON.stringify(employee.mcp_config, null, 2) : '{}');
  }, [employee]);

  const save = async () => {
    setError('');
    const body: Record<string, unknown> = { memory_enabled: memory, max_concurrent: concurrency };
    if (employee.is_owner) {
      body.access = access;
      body.access_members = access === 'members' ? accessMembers : [];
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
      toast.success(t('common.saved'));
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <Field label={t('form.access')} hint={!employee.is_owner ? t('access.ownerOnly') : undefined}>
        <AccessPicker
          access={access}
          members={members}
          selected={accessMembers}
          ownerId={employee.owner_id}
          disabled={!employee.is_owner}
          onChange={(p) => {
            if (p.access) setAccess(p.access);
            if (p.access_members) setAccessMembers(p.access_members);
          }}
        />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <Switch checked={memory} disabled={!editable} onCheckedChange={setMemory} aria-label={t('form.memory')} />
        {t('form.memory')}
        <span className="text-xs text-[var(--text-tertiary)]">{t('settings.memoryHint')}</span>
      </label>
      <Field label={t('form.concurrency')} hint={t('settings.concurrencyHint')}>
        <ConcurrencyInput value={concurrency} disabled={!editable} onChange={setConcurrency} />
      </Field>
      <Field label={t('settings.mcp')} hint={t('settings.mcpHint')}>
        {employee.mcp_config === null ? (
          <p className="text-sm text-[var(--text-tertiary)]">
            {employee.mcp_config_redacted ? t('settings.mcpRedacted') : t('detail.none')}
          </p>
        ) : (
          <Textarea
            value={mcp}
            onChange={setMcp}
            rows={8}
            disabled={!editable}
            className="font-mono text-xs"
            aria-label={t('settings.mcp')}
          />
        )}
      </Field>
      {editable && (
        <Button size="sm" className="self-start" onClick={() => void save()} loading={busy}>
          {t('common.save')}
        </Button>
      )}
      {error && <p className="text-sm text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}
