import { useQuery } from '@tanstack/react-query';
import { Globe, Lock, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { ActorFace } from '../avatar/ActorAvatar';
import { AccessRadioGroup } from '../components/AccessRadioGroup';
import { ActorField, ActorMultiField, actorOption } from '../components/ActorField';
import { TeamTip } from '../components/TeamTip';
import { PropertyButton } from '../issues/pickers';
import { teamQueryClient } from '../query/client';
import { projectKeys } from '../query/queries';
import { useSpace } from '../spaces/useSpace';
import { type ProjectVisibility, type TeamProject } from './model';

type MemberList = { members: { user_id: string }[]; manager_id: string | null };

export function PrivateProjectLock() {
  const { t } = useTranslation('teamProjects');
  return (
    <TeamTip text={t('access.private')}>
      <span role="img" aria-label={t('access.private')} className="inline-flex shrink-0 text-[var(--text-tertiary)]">
        <Lock size={12} aria-hidden />
      </span>
    </TeamTip>
  );
}

function AccessFields({ spaceId, value, setValue, memberIds, changeMembers, immutable, managerId, canManage, busy }: {
  spaceId: string;
  value: ProjectVisibility;
  setValue: (value: ProjectVisibility) => void;
  memberIds: string[];
  changeMembers: (ids: string[]) => void;
  immutable: string[];
  managerId?: string | null;
  canManage: boolean;
  busy?: boolean;
}) {
  const { t } = useTranslation('teamProjects');
  const { members } = useSpace(spaceId);
  const radioGroup = useId();
  const known = new Map(members.map((member) => [member.user_id, member]));
  const listed = [...new Set(memberIds)];
  return (
    <div className="space-y-2">
      <p className="font-medium">{t('access.label')}</p>
      {(['workspace', 'private'] as const).map((choice) => (
        <label key={choice} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 hover:bg-[var(--surface-hover)]">
          <input type="radio" name={radioGroup} checked={value === choice} disabled={!canManage || busy} onChange={() => setValue(choice)} />
          {choice === 'private' ? <Lock size={14} /> : <Globe size={14} />}
          {t(`access.${choice}`)}
        </label>
      ))}
      {value === 'private' && (
        <>
          {canManage && (
            <ActorField
              ariaLabel={t('access.addMember')}
              placeholder={t('access.addMember')}
              value=""
              disabled={busy}
              options={members.filter((member) => member.kind !== 'ai' && !listed.includes(member.user_id))
                .map((member) => actorOption('member', member.user_id, member.display_name || member.username, member.user_id))}
              onChange={(id) => changeMembers([...listed, id])}
            />
          )}
          <ul className="max-h-52 space-y-1 overflow-auto">
            {listed.map((id) => {
              const name = known.get(id)?.display_name || known.get(id)?.username || id;
              return (
                <li key={id} className="flex min-w-0 items-center gap-2 rounded px-2 py-1">
                  <ActorFace type="member" id={id} name={name} />
                  <span title={name} className="min-w-0 flex-1 truncate">{name}</span>
                  {managerId === id && <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{t('access.manager')}</span>}
                  {canManage && !immutable.includes(id) && (
                    <button type="button" disabled={busy} aria-label={t('access.removeMember', { name })}
                      className="shrink-0 rounded p-1 hover:bg-[var(--surface-hover)]"
                      onClick={() => changeMembers(listed.filter((uid) => uid !== id))}><X size={13} /></button>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="text-xs text-[var(--text-secondary)]">{t('access.employeeNotice')}</p>
        </>
      )}
    </div>
  );
}

export function ProjectAccessDraft({ spaceId, value, onChange, memberIds, onMembersChange, requiredIds, portalContainer }: {
  spaceId: string;
  value: ProjectVisibility;
  onChange: (value: ProjectVisibility) => void;
  memberIds: string[];
  onMembersChange: (ids: string[]) => void;
  requiredIds: string[];
  portalContainer: HTMLElement | null;
}) {
  const { t } = useTranslation('teamProjects');
  const { members } = useSpace(spaceId);
  const required = new Set(requiredIds);
  const selected = [...new Set([...requiredIds, ...memberIds])];
  const names = new Map(members.filter((member) => member.kind !== 'ai').map((member) => [
    member.user_id, member.display_name || member.username,
  ]));
  // 实时更新后离开团队的人仍可从草稿里移除。
  const optionIds = new Set([...names.keys(), ...selected]);
  const options = [...optionIds].map((id) =>
    actorOption('member', id, names.get(id) ?? id, id, { disabled: required.has(id) }));

  return (
    <Popover>
      <PopoverTrigger asChild>
        <PropertyButton aria-label={t('access.label')} icon={value === 'private' ? <Lock size={14} /> : <Globe size={14} />}
          label={t(`access.${value}`)} />
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} portalContainer={portalContainer}
        className="z-[10001] w-72 max-w-[calc(100vw-1rem)] max-h-[min(55vh,var(--radix-popover-content-available-height))] space-y-2 overflow-y-auto p-2">
        <div className={cn(SETTINGS_CARD_CLASS, 'overflow-hidden divide-y divide-[var(--settings-theme-card-border)]')}>
          <AccessRadioGroup
            label={t('access.label')}
            options={[
              { value: 'workspace', label: t('access.workspace'), icon: Globe },
              { value: 'private', label: t('access.private'), icon: Lock },
            ]}
            value={value}
            onChange={onChange}
          />
          {value === 'private' && (
            <div className="space-y-2 px-4 py-3">
              {options.length ? (
                <ActorMultiField
                  portalContainer={portalContainer}
                  ariaLabel={t('access.addMember')}
                  placeholder={t('access.addMember')}
                  values={selected}
                  options={options}
                  onToggle={(id) => onMembersChange(memberIds.includes(id)
                    ? memberIds.filter((memberId) => memberId !== id)
                    : [...memberIds, id])}
                />
              ) : (
                <p className="text-12 text-[var(--text-secondary)]">{t('access.noMembers')}</p>
              )}
              <p className="text-xs text-[var(--text-secondary)]">{t('access.employeeNotice')}</p>
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ProjectAccess({ spaceId, project, onSaved }: {
  spaceId: string;
  project: TeamProject;
  onSaved: (project: TeamProject) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const confirmation = useOptionalConfirmDialog();
  const { space, myId } = useSpace(spaceId);
  const current = project.visibility ?? 'workspace';
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<ProjectVisibility>(current);
  const [selected, setSelected] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const key = projectKeys.members(spaceId, project.id);
  const path = `/team/v1/projects/${project.id}`;
  const members = useQuery({ queryKey: key, enabled: open && current === 'private',
    queryFn: () => teamApi.get<MemberList>(`${path}/members`) }, teamQueryClient);
  useEffect(() => {
    if (!open) {
      setValue(current);
      setSelected(null);
    }
  }, [open, current]);

  const persisted = members.data?.members.map((member) => member.user_id) ?? [];
  const manager = members.data?.manager_id;
  const canManage = space?.role === 'owner' || space?.role === 'admin' || (manager != null && manager === myId);
  const lead = project.lead_type === 'member' ? project.lead_id : null;
  const required = [lead, current === 'workspace' ? myId : null].filter((id): id is string => Boolean(id));
  const memberIds = selected ?? [...new Set([...persisted, ...required])];

  async function save() {
    if (busy) return;
    setBusy(true);
    try {
      if (current === 'private' && value === 'workspace') {
        const title = t('access.makePublic');
        const description = t('access.makePublicHint');
        if (!await (confirmation?.confirm({ title, description }) ?? window.confirm(description))) return;
      }
      const additions = value === 'private' ? memberIds.filter((id) => !persisted.includes(id)) : [];
      if (value !== current || additions.length) {
        const result = await teamApi.patch<TeamProject>(path, { visibility: value, member_ids: additions });
        onSaved(result);
      }
      if (value === 'private' && current === 'private') {
        // 自己移出后不能发下一次请求，所以最后处理。
        const removed = persisted.filter((id) => !memberIds.includes(id)).sort((a, b) => Number(a === myId) - Number(b === myId));
        for (const id of removed) await teamApi.del(`${path}/members/${id}`);
      }
      await teamQueryClient.invalidateQueries({ queryKey: key });
      setOpen(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      void members.refetch();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <PropertyButton aria-label={t('access.label')} icon={current === 'private' ? <Lock size={14} /> : <Globe size={14} />}
          label={t(`access.${current}`)} />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 max-w-[calc(100vw-2rem)] space-y-2">
        {members.isError ? (
          <Button variant="secondary" size="xs" onClick={() => void members.refetch()}>{t('access.retry')}</Button>
        ) : current === 'private' && members.isPending ? (
          <p role="status" className="text-sm text-[var(--text-secondary)]">{t('access.loading')}</p>
        ) : (
          <>
            <AccessFields spaceId={spaceId} value={value} setValue={setValue} memberIds={memberIds} canManage={canManage}
              changeMembers={setSelected} immutable={required} managerId={manager} busy={busy} />
            {canManage && (
              <div className="flex justify-end">
                <Button variant="cta" size="sm" loading={busy}
                  disabled={value === current && selected === null} onClick={() => void save()}>{t('access.save')}</Button>
              </div>
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
