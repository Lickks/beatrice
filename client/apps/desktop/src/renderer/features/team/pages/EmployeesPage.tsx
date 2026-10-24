/**
 * 数字员工列表（照 Multica agents-page）：范围（我的 / 全部 / 已归档）、搜索与筛选、
 * 每行头像 + 名称、工作负载、所有者、引擎 / 模型、Access、行菜单（复制、归档 / 恢复）。
 */
import { Plus, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';

import { TeamPage } from '../components/TeamPage';
import { CreateEmployeeDialog } from '../employees/CreateEmployeeDialog';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import { AccessBadge, EmployeeRowMenu, WorkloadBadge, useEmployeeActions } from '../employees/EmployeeBits';
import { selectClass } from '../employees/EmployeeForm';
import { ENGINE_LABEL, ENGINES, workloadOf, type Access, type Engine } from '../employees/types';
import { useEmployees, useSpaceMembers } from '../employees/useEmployees';
import { teamPath, useTeamSpaceId } from '../nav';

type Scope = 'mine' | 'all' | 'archived';

export function EmployeesPage() {
  const { t } = useTranslation('teamEmployees');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const { employees, activeRuns, loaded, error, refresh } = useEmployees(spaceId);
  const members = useSpaceMembers(spaceId);
  const actions = useEmployeeActions(spaceId, refresh);
  const [scope, setScope] = useState<Scope>('mine');
  const [search, setSearch] = useState('');
  const [engine, setEngine] = useState<Engine | ''>('');
  const [access, setAccess] = useState<Access | ''>('');
  const [creating, setCreating] = useState(false);

  const counts = useMemo(() => {
    const c = { mine: 0, all: 0, archived: 0 };
    for (const e of employees) {
      if (e.archived_at) c.archived += 1;
      else {
        c.all += 1;
        if (e.is_owner) c.mine += 1;
      }
    }
    return c;
  }, [employees]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return employees.filter((e) => {
      if (scope === 'archived' ? !e.archived_at : e.archived_at) return false;
      if (scope === 'mine' && !e.is_owner) return false;
      if (engine && e.engine !== engine) return false;
      if (access && e.access !== access) return false;
      return !q || `${e.name} ${e.description} ${e.owner_name}`.toLowerCase().includes(q);
    });
  }, [employees, scope, search, engine, access]);

  const open = (id: string) => navigate(teamPath(spaceId, `employees/${id}`));

  return (
    <TeamPage
      title={t('title')}
      actions={
        <Button size="xs" onClick={() => setCreating(true)}>
          <Plus size={14} />
          {t('new')}
        </Button>
      }
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-default)] px-4 py-2">
        <SegmentedControl<Scope>
          aria-label={t('scope.label')}
          role="tablist"
          value={scope}
          height={28}
          optionHeight={24}
          options={(['mine', 'all', 'archived'] as Scope[]).map((s) => ({
            value: s,
            label: `${t(`scope.${s}`)} ${counts[s]}`,
          }))}
          onValueChange={setScope}
        />
        <Input
          size="sm"
          value={search}
          onChange={setSearch}
          placeholder={t('search')}
          ariaLabel={t('search')}
          className="w-56"
          trailing={<Search size={13} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]" />}
        />
        <select
          aria-label={t('filter.engine')}
          className={selectClass}
          value={engine}
          onChange={(e) => setEngine(e.target.value as Engine | '')}
        >
          <option value="">{t('filter.anyEngine')}</option>
          {ENGINES.map((e) => (
            <option key={e} value={e}>
              {ENGINE_LABEL[e]}
            </option>
          ))}
        </select>
        <select
          aria-label={t('filter.access')}
          className={selectClass}
          value={access}
          onChange={(e) => setAccess(e.target.value as Access | '')}
        >
          <option value="">{t('filter.anyAccess')}</option>
          {(['private', 'members', 'space'] as Access[]).map((a) => (
            <option key={a} value={a}>
              {t(`access.${a}`)}
            </option>
          ))}
        </select>
      </div>

      {error && <p className="px-4 py-3 text-sm text-[var(--error-fg)]">{error}</p>}

      <div role="table" aria-label={t('title')} className="min-w-[760px]">
        <div
          role="row"
          className="grid grid-cols-[minmax(220px,2fr)_120px_140px_minmax(140px,1fr)_120px_40px] gap-3 border-b border-[var(--border-default)] px-4 py-2 text-xs text-[var(--text-tertiary)]"
        >
          <span role="columnheader">{t('columns.employee')}</span>
          <span role="columnheader">{t('columns.workload')}</span>
          <span role="columnheader">{t('columns.owner')}</span>
          <span role="columnheader">{t('columns.engine')}</span>
          <span role="columnheader">{t('columns.access')}</span>
          <span />
        </div>
        {rows.map((e) => (
          <div
            key={e.id}
            role="row"
            tabIndex={0}
            onClick={() => open(e.id)}
            onKeyDown={(ev) => ev.key === 'Enter' && open(e.id)}
            className="grid cursor-pointer grid-cols-[minmax(220px,2fr)_120px_140px_minmax(140px,1fr)_120px_40px] items-center gap-3 border-b border-[var(--border-default)] px-4 py-2 hover:bg-[var(--surface-hover)]"
          >
            <span role="cell" className="flex min-w-0 items-center gap-2.5">
              <EmployeeAvatar avatar={e.avatar} name={e.name} />
              <span className="flex min-w-0 flex-col">
                <span className="flex items-center gap-1.5 truncate text-sm text-[var(--text-primary)]">
                  {e.name}
                  {e.archived_at && (
                    <span className="rounded bg-[var(--surface-chip)] px-1 text-[10px] text-[var(--text-tertiary)]">
                      {t('archived')}
                    </span>
                  )}
                </span>
                {e.description && <span className="truncate text-xs text-[var(--text-tertiary)]">{e.description}</span>}
              </span>
            </span>
            <span role="cell">
              <WorkloadBadge {...workloadOf(activeRuns, e.id)} />
            </span>
            <span role="cell" className="truncate text-xs text-[var(--text-secondary)]">
              {e.owner_name}
            </span>
            <span role="cell" className="truncate text-xs text-[var(--text-secondary)]">
              {ENGINE_LABEL[e.engine]}
              {e.model && <span className="text-[var(--text-tertiary)]"> · {e.model}</span>}
            </span>
            <span role="cell">
              <AccessBadge access={e.access} />
            </span>
            <span role="cell" className="flex justify-end">
              <EmployeeRowMenu employee={e} actions={actions} />
            </span>
          </div>
        ))}
        {loaded && rows.length === 0 && (
          <p className="px-4 py-10 text-center text-sm text-[var(--text-tertiary)]">
            {employees.length === 0 ? t('empty') : t('noMatches')}
          </p>
        )}
      </div>

      <CreateEmployeeDialog
        open={creating}
        onOpenChange={setCreating}
        spaceId={spaceId}
        members={members}
        onSaved={(emp) => {
          refresh();
          open(emp.id);
        }}
      />
    </TeamPage>
  );
}
