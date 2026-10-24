/**
 * Skills 列表（照 Multica skills-page）：名称 + 描述、来源、挂载的数字员工数、创建者、更新时间；
 * 按名称搜索，点一行进详情，右上角「新建 Skill」打开四种方式的新建对话框。
 */
import { BookOpenText, Plus, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

import { TeamPage } from '../components/TeamPage';
import { teamPath, useTeamSpaceId } from '../nav';
import { CreateSkillDialog } from '../skills/CreateSkillDialog';
import { originKey, skillErrorText, useTeamResource, type TeamSkill } from '../skills/skills';

export function SkillsPage() {
  const { t, i18n } = useTranslation('teamSkills');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [q, setQ] = useState('');
  const { data, error, loading } = useTeamResource<TeamSkill[]>(
    `/team/v1/spaces/${encodeURIComponent(spaceId)}/skills`, [],
    (type) => type.startsWith('skill:') || type === 'employee:updated' || type === 'employee:archived',
  );
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (Array.isArray(data) ? data : []).filter(
      (s) => !needle || s.name.toLowerCase().includes(needle) || s.description.toLowerCase().includes(needle));
  }, [data, q]);
  const open = (id: string) => navigate(teamPath(spaceId, `skills/${encodeURIComponent(id)}`));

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
                      <td className="max-w-0 py-2 pr-3">
                        <div className="truncate text-13 font-medium">{s.name}</div>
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
      <CreateSkillDialog open={creating} onOpenChange={setCreating} spaceId={spaceId}
        onCreated={(skill) => open(skill.id)} />
    </TeamPage>
  );
}
