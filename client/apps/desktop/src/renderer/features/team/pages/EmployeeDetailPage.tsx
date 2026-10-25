/**
 * 数字员工详情（照 Multica agent-detail-page）：顶栏「对话」+ 实心「分配任务」+「⋯」（编辑 / 复制 / 转交所有者 / 归档）；
 * 头部头像、名字旁的工作状态、描述、所有者；页签（概览、运行、指令、Skills、环境变量、SSH 主机、设置）；
 * 右侧属性栏放在卡片里、可以收起。概览最上面是「进行中」「最近完成」，点一行看那次的执行记录。按 can_manage 控制可编辑。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { MessageSquare, Plus } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import { AccessBadge, EmployeeMenu, WorkloadBadge, useEmployeeActions } from '../employees/EmployeeBits';
import { RunsOverview, RunsTab } from '../employees/EmployeeRuns';
import { EnvTab, InstructionsTab, SettingsTab, SshTab, StartersCard, TAB_BODY, type DetailTab } from '../employees/EmployeeTabs';
import { ENGINE_LABEL, employeeApi, workloadOf, type EmployeeRun, type SpaceMember, type TeamEmployee } from '../employees/types';
import { isEmployeeEvent, useSpaceMembers } from '../employees/useEmployees';
import { CreateIssueDialog } from '../issues/CreateIssueDialog';
import { IssueCatalogProvider } from '../issues/catalog';
import { RunTranscriptDialog } from '../issues/detail/ExecutionLog';
import { teamPath, useTeamSpaceId } from '../nav';
import { EmployeeSkillsTab } from '../skills/EmployeeSkillsTab';
import { EmployeeUsageCard } from '../usage/EmployeeUsageCard';

export function EmployeeDetailPage() {
  const spaceId = useTeamSpaceId();
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <EmployeeDetail spaceId={spaceId} />
    </IssueCatalogProvider>
  );
}

function EmployeeDetail({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation('teamEmployees');
  const { employeeId = '' } = useParams<{ employeeId: string }>();
  const navigate = useNavigate();
  const members = useSpaceMembers(spaceId);
  const [employee, setEmployee] = useState<TeamEmployee | null>(null);
  const [runs, setRuns] = useState<EmployeeRun[]>([]);
  const [runsLoaded, setRunsLoaded] = useState(false);
  const [missing, setMissing] = useState(false);
  const [tab, setTab] = useState<DetailTab>('overview');
  const [assigning, setAssigning] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const [transcript, setTranscript] = useState<EmployeeRun | null>(null);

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
      .runs(spaceId, employeeId)
      .then((list) => setRuns(Array.isArray(list) ? list : []))
      .catch(() => setRuns([]))
      .finally(() => setRunsLoaded(true));
  }, [employeeId, spaceId]);
  useEffect(load, [load]);
  useEffect(() => setTab('overview'), [employeeId]);
  useTeamEvents((e) => {
    if (isEmployeeEvent(e.type)) load();
  });
  const actions = useEmployeeActions(spaceId, load);
  const back = () => navigate(teamPath(spaceId, 'employees'));

  if (missing || !employee) {
    return (
      <TeamPage title={t('title')} pane>
        {missing && <p className="p-6 text-sm text-[var(--text-secondary)]">{t('detail.notFound')}</p>}
      </TeamPage>
    );
  }

  const manage = Boolean(employee.can_manage);
  const archived = Boolean(employee.archived_at);
  const invocable = Boolean(employee.can_invoke) && !archived;
  const tabs: DetailTab[] = ['overview', 'runs', 'instructions', 'skills', ...(manage ? (['env', 'ssh'] as DetailTab[]) : []), 'settings'];

  return (
    <TeamPage
      pane
      title={
        <span className="flex min-w-0 items-center gap-2">
          <button type="button" onClick={back} className="shrink-0 font-normal text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
            {t('title')}
          </button>
          <span className="shrink-0 text-[var(--text-tertiary)]" aria-hidden>
            /
          </span>
          <span className="truncate" title={employee.name}>
            {employee.name}
          </span>
        </span>
      }
      actions={
        <>
          {invocable && (
            <>
              <Button
                variant="secondary"
                size="md"
                compact
                onClick={() => navigate(teamPath(spaceId, `chat?employee=${encodeURIComponent(employee.id)}`))}
              >
                <MessageSquare size={14} />
                {t('actions.chat')}
              </Button>
              <Button variant="cta" size="md" compact onClick={() => setAssigning(true)}>
                <Plus size={14} />
                {t('actions.assign')}
              </Button>
            </>
          )}
          <EmployeeMenu
            employee={employee}
            actions={actions}
            onEdit={() => setTab('settings')}
            onTransfer={() => setTransferring(true)}
          />
        </>
      }
      aside={<Properties employee={employee} />}
      asideCollapseKey="team.employeeDetail.asideHidden"
    >
      <div className="flex min-w-0 items-start gap-4 px-6 pt-6">
        <EmployeeAvatar avatar={employee.avatar} name={employee.name} size={52} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-3">
            <span className="truncate text-20 font-semibold text-[var(--settings-section-title)]" title={employee.name}>
              {employee.name}
            </span>
            {archived ? (
              <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 text-xs text-[var(--text-secondary)]">{t('archived')}</span>
            ) : (
              <WorkloadBadge {...workloadOf(runs, employee.id)} />
            )}
          </div>
          <p className={cn('text-13', employee.description ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]')}>
            {employee.description || t('detail.noDescription')}
          </p>
          <span className="text-12 text-[var(--text-secondary)]">{t('detail.ownedBy', { name: employee.owner_name })}</span>
        </div>
      </div>
      <nav role="tablist" className="mt-4 flex gap-1 overflow-x-auto border-b border-[var(--border-default)] px-6">
        {tabs.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={cn(
              '-mb-px shrink-0 border-b-2 px-2.5 py-2 text-sm text-[var(--text-secondary)]',
              tab === id ? 'border-[var(--text-primary)] font-medium text-[var(--text-primary)]' : 'border-transparent hover:text-[var(--text-primary)]',
            )}
          >
            {t(`tabs.${id}`)}
          </button>
        ))}
      </nav>
      <div className="px-6 py-5">
        {tab === 'overview' && (
          <div className={TAB_BODY}>
            <RunsOverview runs={runs} loaded={runsLoaded} spaceId={spaceId} onOpen={setTranscript} onShowAll={() => setTab('runs')} />
            <StartersCard employee={employee} />
            <EmployeeUsageCard employeeId={employee.id} />
          </div>
        )}
        {tab === 'runs' && <RunsTab runs={runs} loaded={runsLoaded} spaceId={spaceId} onOpen={setTranscript} />}
        {tab === 'instructions' && <InstructionsTab employee={employee} onSaved={setEmployee} />}
        {tab === 'skills' && <EmployeeSkillsTab spaceId={spaceId} employeeId={employee.id} canManage={manage} />}
        {tab === 'env' && manage && <EnvTab employee={employee} />}
        {tab === 'ssh' && manage && <SshTab employee={employee} />}
        {tab === 'settings' && <SettingsTab employee={employee} members={members} onSaved={setEmployee} />}
      </div>

      {assigning && (
        <CreateIssueDialog
          spaceId={spaceId}
          open
          onOpenChange={setAssigning}
          defaults={{ assignee_type: 'employee', assignee_id: employee.id }}
          onCreated={load}
        />
      )}
      <TransferDialog
        open={transferring}
        onOpenChange={setTransferring}
        employee={employee}
        members={members}
        onDone={setEmployee}
      />
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} onChanged={load} />
    </TeamPage>
  );
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-1.5 text-13">
      <span className="w-20 shrink-0 text-12 text-[var(--text-secondary)]">{label}</span>
      <span className="min-w-0 flex-1 break-words text-[var(--text-primary)]">{children}</span>
    </div>
  );
}

function Properties({ employee }: { employee: TeamEmployee }) {
  const { t } = useTranslation('teamEmployees');
  const { t: tc } = useTranslation();
  return (
    <div className="p-3">
      <div className={cn(SETTINGS_CARD_CLASS, 'px-4 py-3')}>
        <h2 className="pb-1 text-14 font-medium text-[var(--settings-section-title)]">{t('detail.properties')}</h2>
        <Prop label={t('columns.owner')}>{employee.owner_name}</Prop>
        <Prop label={t('form.access')}>
          <AccessBadge access={employee.access} />
        </Prop>
        <Prop label={t('form.engine')}>{ENGINE_LABEL[employee.engine]}</Prop>
        <Prop label={t('form.model')}>{employee.model || t('form.modelDefault')}</Prop>
        <Prop label={t('form.effort')}>
          {employee.effort ? tc(`effortLevels.${employee.effort}`, { defaultValue: employee.effort }) : t('form.effortDefault')}
        </Prop>
        <Prop label={t('form.concurrency')}>{employee.max_concurrent}</Prop>
        <Prop label={t('form.memory')}>{employee.memory_enabled ? t('common.on') : t('common.off')}</Prop>
        <Prop label={t('detail.account')}>
          <span className="break-all font-mono text-12">{employee.username}</span>
        </Prop>
        <Prop label={t('detail.created')}>{new Date(employee.created_at).toLocaleDateString()}</Prop>
      </div>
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
            className="h-9 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 text-13 text-[var(--text-primary)] outline-none disabled:opacity-60"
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
            <Button variant="secondary" size="md" compact onClick={() => onOpenChange(false)} disabled={busy}>
              {t('common.cancel')}
            </Button>
            <Button variant="cta" size="md" compact onClick={() => void submit()} disabled={!target || busy} loading={busy}>
              {t('transfer.confirm')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
