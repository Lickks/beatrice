/** 列表与详情共用的小块：工作负载、Access 标签、行操作（复制 / 归档 / 恢复）。 */
import { Archive, ArchiveRestore, Copy, Globe, Lock, MoreHorizontal, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { teamPath } from '../nav';
import { employeeApi, type Access, type TeamEmployee, type Workload } from './types';

const WORKLOAD_DOT: Record<Workload, string> = {
  working: 'bg-[var(--remote-status-ready)]',
  queued: 'bg-[var(--remote-status-progress)]',
  idle: 'bg-[var(--remote-status-disconnected)]',
};

export function WorkloadBadge({ state, running, queued }: { state: Workload; running: number; queued: number }) {
  const { t } = useTranslation('teamEmployees');
  const text =
    state === 'working'
      ? t('workload.working', { n: running })
      : state === 'queued'
        ? t('workload.queued', { n: queued })
        : t('workload.idle');
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
      <span className={cn('size-1.5 rounded-full', WORKLOAD_DOT[state])} aria-hidden />
      {text}
    </span>
  );
}

const ACCESS_ICON: Record<Access, typeof Lock> = { private: Lock, members: Users, space: Globe };

export function AccessBadge({ access }: { access: Access }) {
  const { t } = useTranslation('teamEmployees');
  const Icon = ACCESS_ICON[access];
  return (
    <span className="inline-flex items-center gap-1 text-xs text-[var(--text-secondary)]">
      <Icon size={12} strokeWidth={1.8} />
      {t(`access.${access}`)}
    </span>
  );
}

/** 复制（任何看得见的人）与归档 / 恢复（所有者、空间 owner/admin）。 */
export function useEmployeeActions(spaceId: string, onChanged?: () => void) {
  const { t } = useTranslation('teamEmployees');
  const navigate = useNavigate();
  const confirm = useOptionalConfirmDialog();
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast.success(ok);
      onChanged?.();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };
  return {
    copy: (emp: TeamEmployee) =>
      run(async () => {
        const created = await employeeApi.copy(emp.id);
        navigate(teamPath(spaceId, `employees/${created.id}`));
      }, t('actions.copied')),
    archive: async (emp: TeamEmployee) => {
      const yes = confirm
        ? await confirm.confirm({
            title: t('actions.archiveConfirmTitle', { name: emp.name }),
            description: t('actions.archiveConfirmBody'),
            confirmText: t('actions.archive'),
            confirmVariant: 'destructive',
          })
        : true;
      if (yes) await run(() => employeeApi.archive(emp.id), t('actions.archived'));
    },
    restore: (emp: TeamEmployee) => run(() => employeeApi.restore(emp.id), t('actions.restored')),
  };
}

export function EmployeeRowMenu({
  employee,
  actions,
}: {
  employee: TeamEmployee;
  actions: ReturnType<typeof useEmployeeActions>;
}) {
  const { t } = useTranslation('teamEmployees');
  const archived = Boolean(employee.archived_at);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary"
          tone="quiet"
          size="xs"
          aria-label={t('actions.more')}
          onClick={(e) => e.stopPropagation()}
        >
          <MoreHorizontal size={14} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
        {!archived && (
          <DropdownMenuItem onSelect={() => void actions.copy(employee)}>
            <Copy size={14} />
            {t('actions.copy')}
          </DropdownMenuItem>
        )}
        {employee.can_manage && !archived && (
          <DropdownMenuItem onSelect={() => void actions.archive(employee)}>
            <Archive size={14} />
            {t('actions.archive')}
          </DropdownMenuItem>
        )}
        {employee.can_manage && archived && (
          <DropdownMenuItem onSelect={() => void actions.restore(employee)}>
            <ArchiveRestore size={14} />
            {t('actions.restore')}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
