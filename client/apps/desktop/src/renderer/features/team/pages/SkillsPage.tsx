/**
 * Skills 列表（照 Multica skills-page）：名称 + 描述 + 标签、来源、挂载的数字员工数、创建者、更新时间；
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

import { teamApi } from '../api';
import { TeamPage } from '../components/TeamPage';
import { LabelChips } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { CreateSkillDialog } from '../skills/CreateSkillDialog';
import { originKey, REFRESHABLE, skillErrorText, useTeamResource, type TeamSkill } from '../skills/skills';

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

  return (
    <TeamPage
      title={t('title')}
      actions={
        <Button size="sm" variant="primary" onClick={() => setCreating(true)}>
          <Plus size={14} />
          {t('new')}
        </Button>
      }
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-4 p-6">
        <p className="text-13 text-muted-foreground">{t('intro')}</p>
        {error ? (
          <p className="text-13 text-[var(--error-fg)]" role="alert">{skillErrorText(t, error)}</p>
        ) : !loading && (data ?? []).length === 0 ? (
          <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-[var(--border-default)] p-10 text-center">
            <BookOpenText size={28} className="text-muted-foreground" />
            <div className="text-sm font-medium">{t('empty.title')}</div>
            <p className="max-w-md text-13 text-muted-foreground">{t('empty.body')}</p>
            <Button size="sm" variant="primary" onClick={() => setCreating(true)}>{t('new')}</Button>
          </div>
        ) : (
          <>
            <Input size="md" className="max-w-xs" value={q} onChange={setQ} placeholder={t('search')}
              ariaLabel={t('search')} trailing={<Search size={14} className="absolute right-3 top-2.5 text-muted-foreground" />} />
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b border-[var(--border-default)] text-12 text-muted-foreground">
                    <th className="w-6 py-2 pr-2 font-normal">
                      <input type="checkbox" aria-label={t('table.selectAll')} checked={allPicked}
                        ref={(el) => {
                          if (el) el.indeterminate = picked.length > 0 && !allPicked;
                        }}
                        onChange={() => setSelected(allPicked ? new Set() : new Set(rows.map((s) => s.id)))} />
                    </th>
                    <th className="py-2 pr-3 font-normal">{t('table.name')}</th>
                    <th className="py-2 pr-3 font-normal">{t('table.usedBy')}</th>
                    <th className="py-2 pr-3 font-normal">{t('table.source')}</th>
                    <th className="py-2 pr-3 font-normal">{t('table.createdBy')}</th>
                    <th className="py-2 font-normal">{t('table.updated')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((s) => (
                    <tr key={s.id} tabIndex={0} role="link" onClick={() => open(s.id)}
                      onKeyDown={(e) => e.key === 'Enter' && open(s.id)}
                      className="cursor-pointer border-b border-[var(--border-default)] last:border-0 hover:bg-[var(--surface-hover)]">
                      <td className="py-2 pr-2" onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" aria-label={t('table.select', { name: s.name })} checked={selected.has(s.id)}
                          onChange={() => toggle(s.id)} />
                      </td>
                      <td className="max-w-0 py-2 pr-3">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-13 font-medium">{s.name}</span>
                          {(s.labels ?? []).length > 0 && <LabelChips labels={s.labels} />}
                        </div>
                        {s.description && <div className="truncate text-12 text-muted-foreground">{s.description}</div>}
                      </td>
                      <td className="whitespace-nowrap py-2 pr-3 text-13">{s.employee_count}</td>
                      <td className="whitespace-nowrap py-2 pr-3 text-12 text-muted-foreground">{t(originKey(s.origin))}</td>
                      <td className="whitespace-nowrap py-2 pr-3 text-12 text-muted-foreground">{s.created_by_name}</td>
                      <td className="whitespace-nowrap py-2 text-12 text-muted-foreground">
                        {new Date(s.updated_at).toLocaleDateString(i18n.language)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {rows.length === 0 && <p className="py-4 text-13 text-muted-foreground">{t('noMatch')}</p>}
            </div>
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
