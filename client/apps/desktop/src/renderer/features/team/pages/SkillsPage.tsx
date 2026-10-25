/**
 * Skills 列表（照 Multica skills-page）：页头图标 + 标题 + 个数，表格垫卡片底（同项目列表）；
 * 名称列吃剩下的宽度（至少 240px），挂了它的数字员工写头像 + 名字，来源、创建者在窄窗口收起；
 * 按名称搜索，点一行进详情，右上角「新建 Skill」打开四种方式的新建对话框。
 * 多选后底部浮条「从来源更新」：逐个重新下载能更新的（GitHub / Skills.sh / ClawHub 来源且有权限），单个失败不影响其余。
 */
import { BookOpenText, Plus, RefreshCw, Search, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { TeamPage } from '../components/TeamPage';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import { EmptyState } from '../inbox/EmptyState';
import { LabelChips } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { CreateSkillDialog } from '../skills/CreateSkillDialog';
import { originKey, REFRESHABLE, skillErrorText, useTeamResource, type TeamSkill } from '../skills/skills';

interface SkillEmployeeLite {
  id: string;
  name: string;
  avatar: string;
  skills?: { id: string }[];
}

/** 挂了它的数字员工：一名写头像 + 名字，多名头像叠起来、超过 3 名补「+N」；没挂写 0 */
function UsedBy({ employees, count }: { employees: SkillEmployeeLite[]; count: number }) {
  if (employees.length === 0) return <span className="text-12 text-[var(--text-tertiary)]">{count}</span>;
  const names = employees.map((e) => e.name).join('、');
  if (employees.length === 1) {
    const e = employees[0];
    return (
      <span className="flex max-w-48 items-center gap-1.5 text-13 text-[var(--text-primary)]" title={names}>
        <EmployeeAvatar avatar={e.avatar} name={e.name} size={20} />
        <span className="truncate">{e.name}</span>
      </span>
    );
  }
  const shown = employees.slice(0, 3);
  return (
    <span className="flex items-center" title={names}>
      <span className="sr-only">{names}</span>
      {shown.map((e) => (
        <span key={e.id} className="-ml-1.5 rounded-md ring-2 ring-[var(--settings-theme-card-bg)] first:ml-0">
          <EmployeeAvatar avatar={e.avatar} name={e.name} size={20} />
        </span>
      ))}
      {employees.length > shown.length && (
        <span className="ml-1.5 text-12 text-[var(--text-secondary)]">+{employees.length - shown.length}</span>
      )}
    </span>
  );
}

const updatable = (s: TeamSkill) => s.can_manage && !!s.origin && REFRESHABLE.includes(s.origin.type);

export function SkillsPage() {
  const { t, i18n } = useTranslation('teamSkills');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [updating, setUpdating] = useState(false);
  const { confirm } = useConfirmDialog();
  const { data, error, loading, refresh } = useTeamResource<TeamSkill[]>(
    `/team/v1/spaces/${encodeURIComponent(spaceId)}/skills`, [],
    (type) => type.startsWith('skill:') || type === 'employee:updated' || type === 'employee:archived',
  );
  // 「数字员工」列要头像和名字：员工列表里带着各自挂的 skill，反过来按 skill 归组
  const { data: employees } = useTeamResource<SkillEmployeeLite[]>(
    `/team/v1/spaces/${encodeURIComponent(spaceId)}/employees`, [],
    (type) => type.startsWith('employee:') || type.startsWith('skill:'),
  );
  const usedBy = useMemo(() => {
    const map = new Map<string, SkillEmployeeLite[]>();
    for (const e of Array.isArray(employees) ? employees : []) {
      for (const s of e.skills ?? []) map.set(s.id, [...(map.get(s.id) ?? []), e]);
    }
    return map;
  }, [employees]);
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (Array.isArray(data) ? data : []).filter(
      (s) => !needle || s.name.toLowerCase().includes(needle) || s.description.toLowerCase().includes(needle));
  }, [data, q]);
  const open = (id: string) => navigate(teamPath(spaceId, `skills/${encodeURIComponent(id)}`));
  const picked = rows.filter((s) => selected.has(s.id));
  const allPicked = rows.length > 0 && picked.length === rows.length;
  const toggle = (id: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  /** Multica UpdateSkillsDialog：逐个刷新、单个失败不中断；全部成功才清空选择，方便重试 */
  const updateFromSource = async () => {
    const targets = picked.filter(updatable);
    const skipped = picked.length - targets.length;
    const ok = await confirm({
      title: t('batch.updateTitle', { count: targets.length }),
      description: [t('batch.updateDesc'), skipped ? t('batch.updateSkipped', { count: skipped }) : ''].filter(Boolean).join(' '),
      confirmText: t('batch.update'),
    });
    if (!ok) return;
    setUpdating(true);
    let failed = 0;
    for (const s of targets) {
      try {
        await teamApi.post(`/team/v1/skills/${encodeURIComponent(s.id)}/refresh`);
      } catch {
        failed++;
      }
    }
    setUpdating(false);
    refresh();
    if (failed === 0) {
      toast.success(t('batch.updated', { count: targets.length }));
      setSelected(new Set());
    } else {
      toast.error(t('batch.partial', { count: targets.length - failed, failed }));
    }
  };

  const empty = !loading && !error && (data ?? []).length === 0;
  const createButton = (size: 'sm' | 'md') => (
    <Button variant="cta" size={size} compact onClick={() => setCreating(true)}>
      <Plus className="h-3.5 w-3.5" />
      {t('new')}
    </Button>
  );
  const th = 'whitespace-nowrap px-2 py-2 font-normal';
  const td = 'whitespace-nowrap px-2 py-2';

  return (
    <TeamPage
      title={t('title')}
      icon={BookOpenText}
      count={loading ? undefined : t('count', { count: (data ?? []).length })}
      actions={!empty && createButton('md')}
    >
      <div className="flex h-full flex-col px-6 py-4">
        {error ? (
          <p className="text-13 text-[var(--error-fg)]" role="alert">{skillErrorText(t, error)}</p>
        ) : empty ? (
          <EmptyState icon={BookOpenText} title={t('empty.title')} hint={t('empty.body')} action={createButton('sm')} />
        ) : (
          <>
            <p className="mb-3 text-13 text-[var(--text-secondary)]">{t('intro')}</p>
            <div className="mb-3 w-72 max-w-full">
              <Input size="md" value={q} onChange={setQ} placeholder={t('search')} ariaLabel={t('search')}
                trailing={<Search size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]" />} />
            </div>
            {rows.length === 0 ? (
              <p className="py-12 text-center text-sm text-[var(--text-secondary)]">{t('noMatch')}</p>
            ) : (
              <div className="min-h-0 overflow-auto rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-[var(--border-default)] text-xs text-[var(--text-secondary)]">
                      <th className="w-8 py-2 pl-4 pr-1 font-normal">
                        <input type="checkbox" aria-label={t('table.selectAll')} checked={allPicked}
                          ref={(el) => {
                            if (el) el.indeterminate = picked.length > 0 && !allPicked;
                          }}
                          onChange={() => setSelected(allPicked ? new Set() : new Set(rows.map((s) => s.id)))} />
                      </th>
                      <th className={th}>{t('table.name')}</th>
                      <th className={th}>{t('table.usedBy')}</th>
                      {/* 窄窗口先收起来源、创建者，名称不被挤 */}
                      <th className={cn(th, 'hidden lg:table-cell')}>{t('table.source')}</th>
                      <th className={cn(th, 'hidden lg:table-cell')}>{t('table.createdBy')}</th>
                      <th className={cn(th, 'pr-4')}>{t('table.updated')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((s) => (
                      <tr key={s.id} tabIndex={0} onClick={() => open(s.id)}
                        onKeyDown={(e) => e.key === 'Enter' && open(s.id)}
                        className="cursor-pointer border-b border-[var(--border-default)] last:border-b-0 hover:bg-[var(--surface-hover)]">
                        <td className="py-2 pl-4 pr-1" onClick={(e) => e.stopPropagation()}>
                          <input type="checkbox" aria-label={t('table.select', { name: s.name })} checked={selected.has(s.id)}
                            onChange={() => toggle(s.id)} />
                        </td>
                        <td className="w-full max-w-0 px-2 py-2">
                          <div className="min-w-[240px]">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="truncate font-medium text-[var(--text-primary)]" title={s.name}>{s.name}</span>
                              {(s.labels ?? []).length > 0 && <LabelChips labels={s.labels} />}
                            </div>
                            {s.description && (
                              <div className="truncate text-12 text-[var(--text-secondary)]" title={s.description}>{s.description}</div>
                            )}
                          </div>
                        </td>
                        <td className={td}>
                          <UsedBy employees={usedBy.get(s.id) ?? []} count={s.employee_count} />
                        </td>
                        <td className={cn(td, 'hidden text-12 text-[var(--text-secondary)] lg:table-cell')}>{t(originKey(s.origin))}</td>
                        <td className={cn(td, 'hidden text-12 text-[var(--text-secondary)] lg:table-cell')}>{s.created_by_name}</td>
                        <td className={cn(td, 'pr-4 text-12 text-[var(--text-secondary)]')}>
                          {new Date(s.updated_at).toLocaleDateString(i18n.language)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
      {picked.length > 0 && (
        <div role="toolbar" aria-label={t('batch.selected', { count: picked.length })}
          className="sticky bottom-4 z-50 mx-auto flex w-fit items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1.5 shadow-lg">
          <span className="flex items-center gap-1.5 border-r border-[var(--border-default)] pl-1 pr-2 text-13 font-medium">
            {t('batch.selected', { count: picked.length })}
            <button type="button" aria-label={t('batch.clear')} onClick={() => setSelected(new Set())}
              className="rounded p-0.5 hover:bg-[var(--surface-hover)]">
              <X size={13} className="text-muted-foreground" />
            </button>
          </span>
          <Button size="sm" variant="secondary" tone="quiet" loading={updating}
            disabled={!picked.some(updatable)} title={picked.some(updatable) ? undefined : t('batch.updateNone')}
            onClick={() => void updateFromSource()}>
            <RefreshCw size={14} />
            {t('batch.update')}
          </Button>
        </div>
      )}
      <CreateSkillDialog open={creating} onOpenChange={setCreating} spaceId={spaceId}
        onCreated={(skill) => open(skill.id)} />
    </TeamPage>
  );
}
