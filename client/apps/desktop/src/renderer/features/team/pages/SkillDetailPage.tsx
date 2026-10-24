/**
 * Skill 详情（照 Multica skill-detail-page）：左边文件树（SKILL.md 置顶），中间查看 / 编辑；
 * 右侧栏是名称描述、来源（可「从来源更新」）、挂载它的数字员工（挂载 / 卸载 / 启用开关）和删除。
 * 只有创建者和团队空间 owner/admin 能改内容；挂载看的是能不能管那个数字员工。
 */
import { FilePlus, FileText, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { TeamPage } from '../components/TeamPage';
import { teamPath, useTeamSpaceId } from '../nav';
import {
  REFRESHABLE,
  SKILL_MD,
  originKey,
  skillErrorText,
  useTeamResource,
  type TeamSkillDetail,
} from '../skills/skills';
import { SkillLabels } from '../skills/SkillLabels';

interface EmployeeLite {
  id: string;
  name: string;
  can_manage?: boolean;
}

export function SkillDetailPage() {
  const { t } = useTranslation('teamSkills');
  const spaceId = useTeamSpaceId();
  const { skillId = '' } = useParams<{ skillId: string }>();
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const path = `/team/v1/skills/${encodeURIComponent(skillId)}`;
  const { data: skill, error, refresh, setData } = useTeamResource<TeamSkillDetail | null>(
    path, null, (type) => type.startsWith('skill:') || type.startsWith('employee:'));
  const [selected, setSelected] = useState(SKILL_MD);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [newPath, setNewPath] = useState<string | null>(null);

  const files = useMemo(() => skill ? [{ id: '', path: SKILL_MD, content: skill.content }, ...skill.files] : [],
    [skill]);
  const current = files.find((f) => f.path === selected) ?? files[0];
  useEffect(() => setDraft(null), [selected]);

  if (error) {
    return (
      <TeamPage title={t('title')}>
        <p className="p-6 text-13 text-[var(--error-fg)]" role="alert">{skillErrorText(t, error)}</p>
      </TeamPage>
    );
  }
  if (!skill || !current) return <TeamPage title={t('title')} />;

  const fail = (e: unknown) => toast.error(skillErrorText(t, e));
  const text = draft ?? current.content;
  const dirty = draft !== null && draft !== current.content;

  const save = async () => {
    setSaving(true);
    try {
      if (current.path === SKILL_MD) setData(await teamApi.put<TeamSkillDetail>(path, { content: text }));
      else await teamApi.put(`${path}/files`, { path: current.path, content: text });
      setDraft(null);
      toast.success(t('detail.saved'));
      refresh();
    } catch (e) {
      fail(e);
    } finally {
      setSaving(false);
    }
  };

  const addFile = async () => {
    const name = (newPath ?? '').trim();
    if (!name) return setNewPath(null);
    try {
      await teamApi.put(`${path}/files`, { path: name, content: '' });
      setNewPath(null);
      refresh();
      setSelected(name);
    } catch (e) {
      fail(e);
    }
  };

  const removeFile = async () => {
    const ok = await confirm({
      title: t('detail.deleteFileTitle', { path: current.path }),
      description: t('detail.deleteFileDesc'),
      confirmText: t('detail.delete'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(`${path}/files/${encodeURIComponent(current.id)}`);
      setSelected(SKILL_MD);
      refresh();
    } catch (e) {
      fail(e);
    }
  };

  const removeSkill = async () => {
    const ok = await confirm({
      title: t('detail.deleteTitle', { name: skill.name }),
      description: t('detail.deleteDesc', { count: skill.employees.length }),
      confirmText: t('detail.delete'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(path);
      toast.success(t('detail.deleted'));
      navigate(teamPath(spaceId, 'skills'));
    } catch (e) {
      fail(e);
    }
  };

  const refreshFromSource = async () => {
    const ok = await confirm({
      title: t('detail.refreshTitle'),
      description: t('detail.refreshDesc'),
      confirmText: t('detail.refresh'),
    });
    if (!ok) return;
    setRefreshing(true);
    try {
      setData(await teamApi.post<TeamSkillDetail>(`${path}/refresh`));
      setDraft(null);
      toast.success(t('detail.refreshed'));
    } catch (e) {
      fail(e);
    } finally {
      setRefreshing(false);
    }
  };

  const canRefresh = skill.can_manage && !!skill.origin && REFRESHABLE.includes(skill.origin.type);
  return (
    <TeamPage
      title={skill.name}
      actions={
        <>
          {canRefresh && (
            <Button size="sm" variant="secondary" loading={refreshing} onClick={() => void refreshFromSource()}>
              <RefreshCw size={14} />
              {t('detail.refresh')}
            </Button>
          )}
          {skill.can_manage && (
            <Button size="sm" variant="secondary" tone="danger" onClick={() => void removeSkill()}>
              <Trash2 size={14} />
              {t('detail.delete')}
            </Button>
          )}
        </>
      }
      aside={<SkillAside skill={skill} spaceId={spaceId} onChanged={refresh} onSaved={setData} />}
    >
      <div className="flex h-full min-h-0">
        <nav className="flex w-56 shrink-0 flex-col border-r border-[var(--border-default)]" aria-label={t('detail.files')}>
          <div className="flex items-center justify-between px-3 py-2 text-12 text-muted-foreground">
            {t('detail.files')}
            {skill.can_manage && (
              <Button size="xxs" variant="secondary" tone="quiet" compact aria-label={t('detail.newFile')}
                onClick={() => setNewPath('')}>
                <FilePlus size={13} />
              </Button>
            )}
          </div>
          {newPath !== null && (
            <div className="px-2 pb-2">
              <Input size="sm" mono autoFocus ariaLabel={t('detail.newFile')} value={newPath} onChange={setNewPath}
                placeholder="templates/report.md" onBlur={() => !newPath.trim() && setNewPath(null)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void addFile();
                  if (e.key === 'Escape') setNewPath(null);
                }} />
            </div>
          )}
          <ul className="min-h-0 flex-1 overflow-auto pb-2">
            {files.map((f) => (
              <li key={f.path}>
                <button type="button" onClick={() => setSelected(f.path)} title={f.path}
                  className={cn('flex w-full items-center gap-1.5 px-3 py-1 text-left text-13 hover:bg-[var(--surface-hover)]',
                    f.path === current.path && 'bg-[var(--surface-hover)] font-medium')}>
                  <FileText size={13} className="shrink-0 text-muted-foreground" />
                  <span className="truncate font-mono text-12">{f.path}</span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-10 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-4">
            <span className="min-w-0 flex-1 truncate font-mono text-12">{current.path}</span>
            {skill.can_manage && current.path !== SKILL_MD && (
              <Button size="xs" variant="secondary" tone="quiet" onClick={() => void removeFile()}>
                {t('detail.deleteFile')}
              </Button>
            )}
            {skill.can_manage && (
              <Button size="xs" variant="primary" disabled={!dirty} loading={saving} onClick={() => void save()}>
                {t('detail.save')}
              </Button>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-4">
            {skill.can_manage ? (
              <Textarea aria-label={current.path} className="h-full min-h-80 font-mono text-12" value={text}
                onChange={setDraft} />
            ) : current.path.toLowerCase().endsWith('.md') ? (
              <MarkdownRenderer content={text} workingDir="" />
            ) : (
              <pre className="whitespace-pre-wrap font-mono text-12">{text}</pre>
            )}
          </div>
        </section>
      </div>
    </TeamPage>
  );
}

function SkillAside({ skill, spaceId, onChanged, onSaved }: {
  skill: TeamSkillDetail;
  spaceId: string;
  onChanged: () => void;
  onSaved: (s: TeamSkillDetail) => void;
}) {
  const { t, i18n } = useTranslation('teamSkills');
  const [name, setName] = useState(skill.name);
  const [description, setDescription] = useState(skill.description);
  const [employees, setEmployees] = useState<EmployeeLite[]>([]);
  useEffect(() => {
    setName(skill.name);
    setDescription(skill.description);
  }, [skill.name, skill.description]);
  useEffect(() => {
    teamApi
      .get<EmployeeLite[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/employees`)
      .then((list) => setEmployees(Array.isArray(list) ? list : []))
      .catch(() => setEmployees([]));
  }, [spaceId, skill.employees.length]);

  const fail = (e: unknown) => toast.error(skillErrorText(t, e));
  const call = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      onChanged();
    } catch (e) {
      fail(e);
    }
  };
  const emp = (id: string) => `/team/v1/employees/${encodeURIComponent(id)}/skills`;
  const attached = new Set(skill.employees.map((e) => e.id));
  const attachable = employees.filter((e) => e.can_manage && !attached.has(e.id));
  const metaDirty = name.trim() !== skill.name || description.trim() !== skill.description;
  const origin = skill.origin;

  return (
    <div className="flex flex-col gap-5 p-4">
      <section className="flex flex-col gap-2">
        {skill.can_manage ? (
          <>
            <Input size="md" ariaLabel={t('fields.name')} value={name} maxLength={128} onChange={setName} />
            <Textarea aria-label={t('fields.description')} className="min-h-16" value={description}
              onChange={setDescription} placeholder={t('fields.description')} />
            {metaDirty && (
              <Button size="xs" variant="primary" className="self-end" onClick={() => void (async () => {
                try {
                  onSaved(await teamApi.put<TeamSkillDetail>(`/team/v1/skills/${encodeURIComponent(skill.id)}`,
                    { name: name.trim(), description: description.trim() }));
                  toast.success(t('detail.saved'));
                } catch (e) {
                  fail(e);
                }
              })()}>
                {t('detail.save')}
              </Button>
            )}
          </>
        ) : (
          <p className="text-13 text-muted-foreground">{skill.description || t('detail.noDescription')}</p>
        )}
      </section>

      <section className="flex flex-col gap-1 text-12">
        <div className="text-muted-foreground">{t('detail.source')}</div>
        <div className="text-13">{t(originKey(origin))}</div>
        {origin?.source_url && <div className="break-all font-mono text-muted-foreground">{origin.source_url}</div>}
        {origin?.source_path && <div className="break-all font-mono text-muted-foreground">{origin.source_path}</div>}
        <div className="mt-2 text-muted-foreground">
          {t('detail.createdBy', {
            name: skill.created_by_name, date: new Date(skill.created_at).toLocaleDateString(i18n.language),
          })}
        </div>
      </section>

      <SkillLabels spaceId={spaceId} skillId={skill.id} labels={skill.labels ?? []} canManage={skill.can_manage}
        onChanged={onChanged} />

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-13 font-medium">{t('detail.employees', { count: skill.employees.length })}</span>
          {attachable.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="xs" variant="secondary">{t('detail.attach')}</Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {attachable.map((e) => (
                  <DropdownMenuItem key={e.id}
                    onSelect={() => void call(() => teamApi.post(`${emp(e.id)}/add`, { skill_ids: [skill.id] }))}>
                    {e.name}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
        {skill.employees.length === 0 && <p className="text-12 text-muted-foreground">{t('detail.noEmployees')}</p>}
        <ul className="flex flex-col gap-1">
          {skill.employees.map((e) => (
            <li key={e.id} className="flex items-center gap-2 text-13">
              <span className="min-w-0 flex-1 truncate">{e.name}</span>
              <Switch checked={e.enabled} disabled={!e.can_manage} aria-label={t('detail.enabledFor', { name: e.name })}
                onCheckedChange={(enabled) => void call(() =>
                  teamApi.put(`${emp(e.id)}/${encodeURIComponent(skill.id)}/enabled`, { enabled }))} />
              {e.can_manage && (
                <Button size="xxs" variant="secondary" tone="quiet" compact aria-label={t('detail.detach', { name: e.name })}
                  onClick={() => void call(() => teamApi.del(`${emp(e.id)}/${encodeURIComponent(skill.id)}`))}>
                  <X size={13} />
                </Button>
              )}
            </li>
          ))}
        </ul>
        <p className="text-12 text-muted-foreground">{t('detail.nextRun')}</p>
      </section>
    </div>
  );
}
