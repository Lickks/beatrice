/**
 * 设置·成员（照 Multica members-tab）：顶部常驻「添加成员」卡片（搜索 + 角色 + 候选逐个添加），下面成员名册
 * （头像、名字、角色徽标、加入时间、行尾「…」菜单），名册右上角按名字 / 用户名筛。owner/admin 从现有真人用户里搜索添加（admin/member）、
 * 改角色、移除；涉及 owner 的操作只有 owner 能做，自己那行不给菜单。
 * 没有邮件邀请：Beatrice 的用户都由管理员建好。
 */
import { Check, MoreHorizontal, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  SETTINGS_CARD_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
  SETTINGS_SECTION_TITLE_CLASS,
} from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { matchesPinyin } from '../../employees/activity';
import { ActorAvatar } from '../../inbox/ActorAvatar';
import { ROLE_ICON, RoleBadge } from '../../members/MemberBits';
import { useTeamSpaceId } from '../../nav';
import { spaceErrorText } from '../../spaces/spaceForm';
import { useSpace, type SpaceMember, type SpaceRole } from '../../spaces/useSpace';
import { SelectField } from '@/components/ui/select';

interface Candidate {
  user_id: string;
  username: string;
  display_name: string;
  avatar?: string;
}

const ROLES: SpaceRole[] = ['owner', 'admin', 'member'];

function AddMember({ spaceId, onAdded }: { spaceId: string; onAdded: () => void }) {
  const { t } = useTranslation('teamSpaces');
  const [q, setQ] = useState('');
  const [role, setRole] = useState<'admin' | 'member'>('member');
  const [found, setFound] = useState<Candidate[]>([]);
  const [adding, setAdding] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      teamApi
        .get<Candidate[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/candidates?q=${encodeURIComponent(q.trim())}`)
        .then((list) => live && setFound(Array.isArray(list) ? list : []))
        .catch(() => live && setFound([]));
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [spaceId, q]);

  const add = async (c: Candidate) => {
    setAdding(c.user_id);
    try {
      await teamApi.post(`/team/v1/spaces/${encodeURIComponent(spaceId)}/members`, { user_id: c.user_id, role });
      toast.success(t('members.added', { name: c.display_name }));
      setFound((list) => list.filter((x) => x.user_id !== c.user_id));
      onAdded();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    } finally {
      setAdding(null);
    }
  };

  return (
    <section data-settings-anchor="add" className={cn(SETTINGS_CARD_CLASS, 'gap-3 p-4')} aria-label={t('members.addTitle')}>
      <h3 className={SETTINGS_ROW_LABEL_CLASS}>{t('members.addTitle')}</h3>
      {/* 照 Multica 常驻邀请卡片：一行「搜索 + 角色 + 候选」；Beatrice 没有邮件邀请，候选直接列出来逐个添加 */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search size={14} className="pointer-events-none absolute left-3 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
          <Input className="w-full" inputClassName="pl-8" value={q} onChange={setQ}
            placeholder={t('members.searchPlaceholder')} ariaLabel={t('members.searchPlaceholder')} />
        </div>
        <SelectField
          ariaLabel={t('members.roleLabel')}
          className="w-[120px]"
          value={role}
          onValueChange={setRole}
          options={[
            { value: 'member', label: t('roles.member'), icon: <ROLE_ICON.member size={14} strokeWidth={1.8} aria-hidden />, description: t('members.roleDesc.member') },
            { value: 'admin', label: t('roles.admin'), icon: <ROLE_ICON.admin size={14} strokeWidth={1.8} aria-hidden />, description: t('members.roleDesc.admin') },
          ]}
        />
      </div>
      <ul className="-mx-2 max-h-52 overflow-auto">
        {found.length === 0 && <li className="px-2 py-2 text-13 text-[var(--text-tertiary)]">{t('members.noCandidates')}</li>}
        {found.map((c) => (
          <li key={c.user_id} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-[var(--surface-hover)]">
            <ActorAvatar type="member" name={c.display_name} avatar={c.avatar} />
            <span className="min-w-0 flex-1 truncate text-13">
              {c.display_name}
            </span>
            <Button size="xs" variant="secondary" loading={adding === c.user_id} disabled={adding !== null}
              onClick={() => void add(c)}>
              {t('members.add')}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function MemberRow({
  member,
  isSelf,
  canManage,
  isOwner,
  onChange,
}: {
  member: SpaceMember;
  isSelf: boolean;
  canManage: boolean;
  isOwner: boolean;
  onChange: (member: SpaceMember, role: SpaceRole | null) => void;
}) {
  const { t, i18n } = useTranslation('teamSpaces');
  // members-roles：涉及 owner 的提升、降级、移除只有 owner；自己的角色不在这里改（离开在「通用」）
  const editable = canManage && !isSelf && (member.role !== 'owner' || isOwner);
  const roles = ROLES.filter((r) => r === member.role || r !== 'owner' || isOwner);
  return (
    <tr className="border-b border-[var(--settings-theme-card-border)] last:border-0">
      <td className="py-2.5 pl-4 pr-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <ActorAvatar type="member" id={member.user_id} name={member.display_name} avatar={member.avatar} size="lg" />
          <div className="min-w-0">
            <div className="truncate text-13 font-medium">
              {member.display_name}
              {isSelf && <span className="ml-1.5 text-12 font-normal text-[var(--text-tertiary)]">{t('members.you')}</span>}
            </div>
          </div>
        </div>
      </td>
      <td className="w-[120px] py-2.5 pr-2"><RoleBadge role={member.role} /></td>
      <td className="w-[120px] whitespace-nowrap py-2.5 pr-2 text-12 text-[var(--text-tertiary)]">
        {member.created_at ? new Date(member.created_at).toLocaleDateString(i18n.language) : ''}
      </td>
      <td className="w-12 py-2.5 pr-3 text-right">
        {editable && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="xs" variant="secondary" tone="quiet" compact
                aria-label={t('members.actions', { name: member.display_name })}>
                <MoreHorizontal size={14} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuLabel>{t('members.changeRole')}</DropdownMenuLabel>
              {roles.map((r) => {
                const Icon = ROLE_ICON[r];
                const current = r === member.role;
                return (
                  // 名字沿用「设为X」，当前角色只写角色名且点了不动作
                  <DropdownMenuItem key={r} className="items-start gap-2" aria-label={current ? t(`roles.${r}`) : t('members.setRole', { role: t(`roles.${r}`) })}
                    onSelect={() => !current && onChange(member, r)}>
                    <Icon size={14} strokeWidth={1.8} aria-hidden className="mt-0.5 shrink-0" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span>{t(`roles.${r}`)}</span>
                      <span className="text-12 font-normal text-[var(--text-tertiary)]">{t(`members.roleDesc.${r}`)}</span>
                    </span>
                    {current && <Check size={14} aria-hidden className="mt-0.5 shrink-0" />}
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuSeparator />
              <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => onChange(member, null)}>
                {t('members.remove')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </td>
    </tr>
  );
}

export function MembersSettings() {
  const { t } = useTranslation('teamSpaces');
  const { confirm } = useConfirmDialog();
  const spaceId = useTeamSpaceId();
  const { space, members, myId, refresh } = useSpace(spaceId);
  const [query, setQuery] = useState('');
  if (!space) return null;

  const canManage = space.role === 'owner' || space.role === 'admin';
  const isOwner = space.role === 'owner';
  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}/members`;
  // 照 Multica 名册搜索：名字或用户名包含即可（Beatrice 没有邮箱）
  const needle = query.trim().toLocaleLowerCase();
  const visible = needle
    ? members.filter((m) => m.display_name.toLocaleLowerCase().includes(needle) || matchesPinyin(m.display_name, needle) || m.username.toLocaleLowerCase().includes(needle))
    : members;

  /** role 为 null 表示移除。 */
  const change = async (member: SpaceMember, role: SpaceRole | null) => {
    if (role === null) {
      const ok = await confirm({
        title: t('members.removeConfirmTitle', { name: member.display_name }),
        description: t('members.removeConfirmDesc', { name: member.display_name }),
        confirmText: t('members.remove'),
        confirmVariant: 'destructive',
      });
      if (!ok) return;
    }
    try {
      const url = `${base}/${encodeURIComponent(member.user_id)}`;
      if (role === null) await teamApi.del(url);
      else await teamApi.patch(url, { role });
      toast.success(role === null ? t('members.removed') : t('members.roleUpdated'));
      refresh();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {canManage && <AddMember spaceId={spaceId} onAdded={refresh} />}
      <section className="flex flex-col gap-3" aria-label={t('members.title', { count: members.length })}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className={SETTINGS_SECTION_TITLE_CLASS}>{t('members.title', { count: members.length })}</h3>
          <div className="relative w-full sm:w-56">
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
            <Input className="w-full" inputClassName="pl-8" value={query} onChange={setQuery}
              placeholder={t('members.filterPlaceholder')} ariaLabel={t('members.filterPlaceholder')} />
          </div>
        </div>
        <div className={SETTINGS_CARD_CLASS}>
          <table className="w-full table-fixed">
            <thead>
              <tr className="border-b border-[var(--settings-theme-card-border)] text-left text-12 text-[var(--text-secondary)]">
                <th className="py-2 pl-4 font-medium">{t('members.colName')}</th>
                <th className="w-[120px] py-2 font-medium">{t('members.colRole')}</th>
                <th className="w-[120px] py-2 font-medium">{t('members.colJoined')}</th>
                <th className="w-12" />
              </tr>
            </thead>
            <tbody>
              {visible.map((m) => (
                <MemberRow key={m.user_id} member={m} isSelf={m.user_id === myId} canManage={canManage}
                  isOwner={isOwner} onChange={(member, role) => void change(member, role)} />
              ))}
            </tbody>
          </table>
          {visible.length === 0 && <p className="px-4 py-6 text-center text-13 text-[var(--text-tertiary)]">{t('members.noMatches')}</p>}
        </div>
      </section>
    </div>
  );
}
