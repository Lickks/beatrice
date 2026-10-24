/**
 * 数字员工详情（照 Multica agent-detail-page）：头部（头像、名称、所有者、工作负载、操作），
 * 页签（概览、指令、Skills、环境变量、SSH 主机、设置），右侧属性栏。按 can_manage 控制可编辑。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { ArchiveRestore, Archive, ArrowLeft, Copy, Pencil, UserRoundCog } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { CreateEmployeeDialog } from '../employees/CreateEmployeeDialog';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import { AccessBadge, WorkloadBadge, useEmployeeActions } from '../employees/EmployeeBits';
import { selectClass } from '../employees/EmployeeForm';
import {
  EnvTab,
  InstructionsTab,
  OverviewTab,
  SettingsTab,
  SshTab,
  type DetailTab,
} from '../employees/EmployeeTabs';
import { ENGINE_LABEL, employeeApi, workloadOf, type EmployeeRun, type SpaceMember, type TeamEmployee } from '../employees/types';
import { isEmployeeEvent, useSpaceMembers } from '../employees/useEmployees';
import { teamPath, useTeamSpaceId } from '../nav';
import { EmployeeSkillsTab } from '../skills/EmployeeSkillsTab';
import { EmployeeUsageCard } from '../usage/EmployeeUsageCard';

export function EmployeeDetailPage() {
  const { t } = useTranslation('teamEmployees');
  const spaceId = useTeamSpaceId();
  const { employeeId = '' } = useParams<{ employeeId: string }>();
  const navigate = useNavigate();
  const members = useSpaceMembers(spaceId);
  const [employee, setEmployee] = useState<TeamEmployee | null>(null);
  const [activeRuns, setActiveRuns] = useState<EmployeeRun[]>([]);
  const [missing, setMissing] = useState(false);
  const [tab, setTab] = useState<DetailTab>('overview');
  const [editing, setEditing] = useState(false);
  const [transferring, setTransferring] = useState(false);

  const load = useCallback(() => {
    employeeApi
      .get(employeeId)
      .then((e) => {
        setEmployee(e);
        setMissing(false);
      })
      .catch((e) => {
        if (decodeTeamError(e).status === 404) setMissing(true);
        else toast.error(decodeTeamError(e).message);
      });
    employeeApi
      .activeRuns(spaceId)
      .then((runs) => setActiveRuns(Array.isArray(runs) ? runs : []))
      .catch(() => setActiveRuns([]));
  }, [employeeId, spaceId]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (isEmployeeEvent(e.type)) load();
  });
  const actions = useEmployeeActions(spaceId, load);

  if (missing) {
    return (
      <TeamPage title={t('title')}>
        <p className="p-6 text-sm text-[var(--text-tertiary)]">{t('detail.notFound')}</p>
      </TeamPage>
    );
  }
  if (!employee) return <TeamPage title={t('title')} />;

  const manage = Boolean(employee.can_manage);
  const archived = Boolean(employee.archived_at);
  const tabs: DetailTab[] = ['overview', 'instructions', 'skills', ...(manage ? (['env', 'ssh'] as DetailTab[]) : []), 'settings'];

  return (
    <TeamPage
      title={
        <span className="flex items-center gap-2">
          <Button
            variant="secondary"
            tone="quiet"
            size="xs"
            aria-label={t('detail.back')}
            onClick={() => navigate(teamPath(spaceId, 'employees'))}
          >
            <ArrowLeft size={14} />
          </Button>
          {employee.name}
        </span>
      }
      actions={
        <>
          {manage && !archived && (
            <Button variant="secondary" size="xs" onClick={() => setEditing(true)}>
              <Pencil size={13} />
              {t('actions.edit')}
            </Button>
          )}
          {!archived && (
            <Button variant="secondary" size="xs" onClick={() => void actions.copy(employee)}>
              <Copy size={13} />
              {t('actions.copy')}
            </Button>
          )}
          {manage && (
            <Button variant="secondary" size="xs" onClick={() => setTransferring(true)}>
              <UserRoundCog size={13} />
              {t('actions.transfer')}
            </Button>
          )}
          {manage &&
            (archived ? (
              <Button variant="secondary" size="xs" onClick={() => void actions.restore(employee)}>
                <ArchiveRestore size={13} />
                {t('actions.restore')}
              </Button>
            ) : (
              <Button variant="secondary" tone="danger" size="xs" onClick={() => void actions.archive(employee)}>
                <Archive size={13} />
                {t('actions.archive')}
              </Button>
            ))}
        </>
      }
      aside={<Properties employee={employee} activeRuns={activeRuns} />}
    >
      <div className="flex items-center gap-3 px-6 pt-5">
        <EmployeeAvatar avatar={employee.avatar} name={employee.name} size={44} />
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-lg font-medium">
            <span className="truncate">{employee.name}</span>
            {archived && (
              <span className="rounded bg-[var(--surface-chip)] px-1.5 text-xs text-[var(--text-tertiary)]">{t('archived')}</span>
            )}
          </div>
          <div className="flex items-center gap-3 text-xs text-[var(--text-tertiary)]">
            <span>{t('detail.ownedBy', { name: employee.owner_name })}</span>
            <WorkloadBadge {...workloadOf(activeRuns, employee.id)} />
          </div>
        </div>
      </div>
      <nav role="tablist" className="mt-4 flex gap-1 border-b border-[var(--border-default)] px-6">
        {tabs.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={cn(
              '-mb-px border-b-2 px-2.5 py-2 text-sm text-[var(--text-secondary)]',
              tab === id ? 'border-[var(--text-primary)] text-[var(--text-primary)]' : 'border-transparent hover:text-[var(--text-primary)]',
            )}
          >
            {t(`tabs.${id}`)}
          </button>
        ))}
      </nav>
      <div className="px-6 py-5">
        {tab === 'overview' && (
          <div className="flex flex-col gap-6">
            <OverviewTab employee={employee} spaceId={spaceId} activeRuns={activeRuns} members={members} />
            <EmployeeUsageCard employeeId={employee.id} />
          </div>
        )}
        {tab === 'instructions' && <InstructionsTab employee={employee} onSaved={setEmployee} />}
        {tab === 'skills' && <EmployeeSkillsTab spaceId={spaceId} employeeId={employee.id} canManage={manage} />}
        {tab === 'env' && manage && <EnvTab employee={employee} />}
        {tab === 'ssh' && manage && <SshTab employee={employee} />}
        {tab === 'settings' && <SettingsTab employee={employee} members={members} onSaved={setEmployee} />}
      </div>

      <CreateEmployeeDialog
        open={editing}
        onOpenChange={setEditing}
        spaceId={spaceId}
        members={members}
        employee={employee}
        onSaved={setEmployee}
      />
      <TransferDialog
        open={transferring}
        onOpenChange={setTransferring}
        employee={employee}
        members={members}
        onDone={setEmployee}
      />
    </TeamPage>
  );
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-1.5 text-sm">
      <span className="w-20 shrink-0 text-xs text-[var(--text-tertiary)]">{label}</span>
      <span className="min-w-0 flex-1 break-words">{children}</span>
    </div>
  );
}

function Properties({ employee, activeRuns }: { employee: TeamEmployee; activeRuns: EmployeeRun[] }) {
  const { t } = useTranslation('teamEmployees');
  return (
    <div className="flex flex-col px-4 py-3">
      <Prop label={t('columns.owner')}>{employee.owner_name}</Prop>
      <Prop label={t('columns.workload')}>
        <WorkloadBadge {...workloadOf(activeRuns, employee.id)} />
      </Prop>
      <Prop label={t('form.engine')}>{ENGINE_LABEL[employee.engine]}</Prop>
      <Prop label={t('form.model')}>{employee.model || t('form.modelDefault')}</Prop>
      <Prop label={t('form.effort')}>{employee.effort || t('form.effortDefault')}</Prop>
      <Prop label={t('form.access')}>
        <AccessBadge access={employee.access} />
      </Prop>
      <Prop label={t('form.concurrency')}>{employee.max_concurrent}</Prop>
      <Prop label={t('form.memory')}>{employee.memory_enabled ? t('common.on') : t('common.off')}</Prop>
      <Prop label={t('detail.account')}>
        <span className="font-mono text-xs">{employee.username}</span>
      </Prop>
      <Prop label={t('detail.created')}>{new Date(employee.created_at).toLocaleDateString()}</Prop>
    </div>
  );
}

/** 转交所有者（ADR-0006）：选团队空间里另一位真人成员；只改所有者，工位、记忆、额度、凭证都不动。 */
export function TransferDialog({
  open,
  onOpenChange,
  employee,
  members,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  employee: TeamEmployee;
  members: SpaceMember[];
  onDone: (e: TeamEmployee) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (open) {
      setTarget('');
      setError('');
    }
  }, [open]);
  const candidates = members.filter((m) => m.kind !== 'ai' && m.user_id !== employee.owner_id);
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      onDone(await employeeApi.transfer(employee.id, target));
      toast.success(t('transfer.done'));
      onOpenChange(false);
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit w-[440px] max-w-[calc(100vw-32px)] flex-col gap-3 p-5"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <Dialog.Title className="text-base font-medium">{t('transfer.title', { name: employee.name })}</Dialog.Title>
          <Dialog.Description className="text-sm text-[var(--text-secondary)]">{t('transfer.body')}</Dialog.Description>
          <select
            aria-label={t('transfer.to')}
            className={selectClass}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">{t('transfer.pick')}</option>
            {candidates.map((m) => (
              <option key={m.user_id} value={m.user_id}>
                {m.display_name || m.username}
              </option>
            ))}
          </select>
          {error && <p className="text-sm text-[var(--error-fg)]">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
              {t('common.cancel')}
            </Button>
            <Button size="sm" onClick={() => void submit()} disabled={!target || busy} loading={busy}>
              {t('transfer.confirm')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
