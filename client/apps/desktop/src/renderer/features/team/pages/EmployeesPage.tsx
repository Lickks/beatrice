/**
 * 数字员工列表（照 Multica agents-page）：页头照 Solo 自动化页（图标、大标题、个数、右侧「新建数字员工」）；
 * 范围（我的 / 全部 / 已归档）、搜索、引擎 / Access 筛选胶囊；表格放在 Solo 设置页那种卡片里，
 * 每行头像 + 名称、工作负载（已归档的写「—」）、所有者、引擎 / 模型、Access、行菜单；页头个数跟当前范围走。窄了先收起所有者和 Access，「⋯」始终在最右。
 * 一个都没有时是图标 + 一句话 + 「新建数字员工」。`?new` 时是新建页（CreateEmployeePage）。
 */
import { Bot, Plus, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';

import { useContextMenu } from '../components/contextMenu';
import { TeamPage } from '../components/TeamPage';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import { ACCESS_LEVELS, AccessBadge, EmployeeMenu, FilterMenu, WorkloadBadge, useEmployeeActions } from '../employees/EmployeeBits';
import { ENGINE_LABEL, ENGINES, workloadOf, type Access, type Engine } from '../employees/types';
import { useEmployees } from '../employees/useEmployees';
import { EmptyState } from '../inbox/EmptyState';
import { teamPath, useTeamSpaceId } from '../nav';
import { CreateEmployeePage } from './CreateEmployeePage';

type Scope = 'mine' | 'all' | 'archived';

/** 卡片宽度不到这个值时收起「所有者」「Access」两列 */
const WIDE_TABLE = 760;

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(Number.POSITIVE_INFINITY);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
}

export function EmployeesPage() {
  const [params] = useSearchParams();
  return params.has('new') ? <CreateEmployeePage /> : <EmployeeList />;
}

function EmployeeList() {
  const { t } = useTranslation('teamEmployees');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const { employees, activeRuns, loaded, error, refresh } = useEmployees(spaceId);
  const actions = useEmployeeActions(spaceId, refresh);
  // 行上右键弹「⋯」那份菜单：整张表一份，记住右键的是哪位
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const [scope, setScope] = useState<Scope>('mine');
  const [search, setSearch] = useState('');
  const [engine, setEngine] = useState<Engine | ''>('');
  const [access, setAccess] = useState<Access | ''>('');
  const { ref, width } = useWidth();
  const wide = width >= WIDE_TABLE;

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
  const create = () => navigate(`${teamPath(spaceId, 'employees')}?new=1`);
  const empty = loaded && employees.length === 0;
  const cols = wide
    ? 'grid-cols-[minmax(0,2fr)_110px_minmax(0,1fr)_minmax(0,1.2fr)_120px_32px]'
    : 'grid-cols-[minmax(0,2fr)_110px_minmax(0,1.2fr)_32px]';
  const newButton = (
    <Button variant="cta" size="md" compact onClick={create}>
      <Plus className="h-3.5 w-3.5" />
      {t('new')}
    </Button>
  );

  return (
    <TeamPage title={t('title')} icon={Bot} count={loaded ? t('count', { count: counts[scope] }) : undefined} actions={!empty && newButton}>
      <div ref={ref} className="flex h-full flex-col gap-3 px-6 py-4">
        {empty ? (
          <EmptyState icon={Bot} title={t('emptyTitle')} hint={t('empty')} action={newButton} />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl<Scope>
                aria-label={t('scope.label')}
                role="tablist"
                value={scope}
                height={32}
                optionHeight={26}
                options={(['mine', 'all', 'archived'] as Scope[]).map((s) => ({
                  value: s,
                  label: `${t(`scope.${s}`)} ${counts[s]}`,
                }))}
                onValueChange={setScope}
              />
              <FilterMenu<Engine>
                label={t('filter.engine')}
                allLabel={t('filter.anyEngine')}
                value={engine}
                options={ENGINES.map((e) => ({ value: e, label: ENGINE_LABEL[e] }))}
                onChange={setEngine}
              />
              <FilterMenu<Access>
                label={t('filter.access')}
                allLabel={t('filter.anyAccess')}
                value={access}
                options={ACCESS_LEVELS.map((a) => ({ value: a, label: t(`access.${a}`) }))}
                onChange={setAccess}
              />
              <div className="ml-auto w-64 max-w-full">
                <Input
                  size="sm"
                  value={search}
                  onChange={setSearch}
                  placeholder={t('search')}
                  ariaLabel={t('search')}
                  trailing={<Search size={13} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]" />}
                />
              </div>
            </div>

            {error && <p className="text-sm text-[var(--error-fg)]">{error}</p>}

            <div role="table" aria-label={t('title')} className={cn(SETTINGS_CARD_CLASS, 'overflow-hidden')}>
              <div
                role="row"
                className={cn('grid items-center gap-3 border-b border-[var(--settings-theme-card-border)] px-4 py-2 text-xs text-[var(--text-secondary)]', cols)}
              >
                <span role="columnheader">{t('columns.employee')}</span>
                <span role="columnheader">{t('columns.workload')}</span>
                {wide && <span role="columnheader">{t('columns.owner')}</span>}
                <span role="columnheader">{t('columns.engine')}</span>
                {wide && <span role="columnheader">{t('columns.access')}</span>}
                <span />
              </div>
              {rows.map((e) => (
                <div
                  key={e.id}
                  role="row"
                  tabIndex={0}
                  onClick={() => open(e.id)}
                  onKeyDown={(ev) => ev.key === 'Enter' && open(e.id)}
                  onContextMenu={(ev) => {
                    setMenuId(e.id);
                    ctx.onContextMenu(ev);
                  }}
                  className={cn(
                    'grid cursor-pointer items-center gap-3 border-b border-[var(--settings-theme-card-border)] px-4 py-2.5 last:border-b-0 hover:bg-[var(--surface-hover)]',
                    cols,
                  )}
                >
                  <span role="cell" className="flex min-w-0 items-center gap-2.5">
                    <EmployeeAvatar avatar={e.avatar} name={e.name} />
                    <span className="flex min-w-0 flex-col">
                      <span className="flex min-w-0 items-center gap-1.5 text-sm text-[var(--text-primary)]">
                        <span className="truncate" title={e.name}>
                          {e.name}
                        </span>
                        {e.archived_at && (
                          <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1 text-10 text-[var(--text-secondary)]">
                            {t('archived')}
                          </span>
                        )}
                      </span>
                      {e.description && (
                        <span className="truncate text-xs text-[var(--text-secondary)]" title={e.description}>
                          {e.description}
                        </span>
                      )}
                    </span>
                  </span>
                  <span role="cell">
                    {e.archived_at ? (
                      <span className="text-xs text-[var(--text-tertiary)]">—</span>
                    ) : (
                      <WorkloadBadge {...workloadOf(activeRuns, e.id)} />
                    )}
                  </span>
                  {wide && (
                    <span role="cell" className="truncate text-xs text-[var(--text-secondary)]" title={e.owner_name}>
                      {e.owner_name}
                    </span>
                  )}
                  <span role="cell" className="truncate text-xs text-[var(--text-secondary)]" title={`${ENGINE_LABEL[e.engine]}${e.model ? ` · ${e.model}` : ''}`}>
                    {ENGINE_LABEL[e.engine]}
                    {e.model && ` · ${e.model}`}
                  </span>
                  {wide && (
                    <span role="cell">
                      <AccessBadge access={e.access} />
                    </span>
                  )}
                  <span role="cell" className="flex justify-end">
                    <EmployeeMenu employee={e} actions={actions} />
                  </span>
                </div>
              ))}
              {loaded && rows.length === 0 && (
                <p className="px-4 py-10 text-center text-sm text-[var(--text-secondary)]">{t('noMatches')}</p>
              )}
            </div>
            {(() => {
              const employee = rows.find((e) => e.id === menuId);
              return employee && <EmployeeMenu employee={employee} actions={actions} ctx={ctx} />;
            })()}
          </>
        )}
      </div>
    </TeamPage>
  );
}
