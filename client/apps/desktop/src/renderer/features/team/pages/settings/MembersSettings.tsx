/**
 * 设置·成员（照 Multica members-tab）：顶部常驻「添加成员」卡片（搜索 + 角色 + 候选逐个添加），下面成员名册
 * （卡片行：头像、名字、「你」徽标、加入时间、角色图标 + 名称、行尾「…」菜单；成员数据没有邮箱，不显示），名册右上角按名字 / 用户名筛。owner/admin 从现有真人用户里搜索添加（admin/member）、
 * 改角色、移除；涉及 owner 的操作只有 owner 能做，自己那行不给菜单。
 * 没有邮件邀请：Beatrice 的用户都由管理员建好。owner/admin 另有「分享链接」（照 Multica 成员页的分享链接页签；
 * 我们没有待接受的邀请，不分页签，直接放在添加成员下面）：选角色和有效期生成一条，复制、撤销，显示已用次数和过期时间。
 */
import { useQuery } from '@tanstack/react-query';
import { Check, Copy, MoreHorizontal, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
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
import { ActorAvatar, ActorFace } from '../../avatar/ActorAvatar';
import { ROLE_ICON } from '../../members/MemberBits';
import { useTeamSpaceId } from '../../nav';
import { teamQueryClient } from '../../query/client';
import { memberCandidateOptions, shareLinkListOptions, type Candidate } from '../../query/pageQueries';
import { spaceErrorText } from '../../spaces/spaceForm';
import { useSpace, type SpaceMember, type SpaceRole } from '../../spaces/useSpace';
import { SelectField } from '@/components/ui/select';
import { SettingsSection, SettingsTab } from './SettingsLayout';

const ROLES: SpaceRole[] = ['owner', 'admin', 'member'];

function AddMember({ spaceId, onAdded }: { spaceId: string; onAdded: () => void }) {
  const { t } = useTranslation('teamSpaces');
  const [q, setQ] = useState('');
  const [role, setRole] = useState<'admin' | 'member'>('member');
  const [typed, setTyped] = useState('');
  const [adding, setAdding] = useState<string | null>(null);

  // 打字停 200ms 才去查
  useEffect(() => {
    const timer = setTimeout(() => setTyped(q.trim()), 200);
    return () => clearTimeout(timer);
  }, [q]);
  const candidatesKey = memberCandidateOptions(spaceId, typed).queryKey;
  const found = useQuery(memberCandidateOptions(spaceId, typed), teamQueryClient).data ?? [];

  const add = async (c: Candidate) => {
    setAdding(c.user_id);
    try {
      await teamApi.post(`/team/v1/spaces/${encodeURIComponent(spaceId)}/members`, { user_id: c.user_id, role });
      toast.success(t('members.added', { name: c.display_name }));
      teamQueryClient.setQueryData<Candidate[]>(candidatesKey, (list) => (list ?? []).filter((x) => x.user_id !== c.user_id));
      onAdded();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    } finally {
      setAdding(null);
    }
  };

  return (
    <SettingsSection anchor="add" title={t('members.addTitle')}>
      <div className={cn(SETTINGS_CARD_CLASS, 'gap-3 p-4')}>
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
              <ActorFace size="md" type="member" id={c.user_id} name={c.display_name} avatar={c.avatar} />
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
      </div>
    </SettingsSection>
  );
}

/** 有效期选项（小时，照 Multica expiryOptions）；空串 = 永不过期 */
const EXPIRY_HOURS = ['24', '168', '720', ''] as const;
type Expiry = (typeof EXPIRY_HOURS)[number];

function ShareLinks({ spaceId }: { spaceId: string }) {
  const { t, i18n } = useTranslation('teamSpaces');
  const [role, setRole] = useState<'admin' | 'member'>('member');
  const [expiry, setExpiry] = useState<Expiry>('168');
  const [busy, setBusy] = useState(false);
  const options = shareLinkListOptions(spaceId);
  const link = useQuery(options, teamQueryClient).data?.[0];
  const refresh = () => void teamQueryClient.invalidateQueries({ queryKey: options.queryKey });

  const run = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await action();
      toast.success(done);
      refresh();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    } finally {
      setBusy(false);
    }
  };
  const create = () => run(() => teamApi.post(`/team/v1/spaces/${encodeURIComponent(spaceId)}/share-links`,
    { role, expires_in: expiry === '' ? null : Number(expiry) }), t('shareLinks.created'));
  const revoke = (id: string) => run(() => teamApi.del(
    `/team/v1/spaces/${encodeURIComponent(spaceId)}/share-links/${encodeURIComponent(id)}`), t('shareLinks.revoked'));
  const copy = (url: string) => navigator.clipboard.writeText(url).then(
    () => toast.success(t('shareLinks.copied')), () => toast.error(t('shareLinks.copyFailed')));

  return (
    <SettingsSection anchor="share-links" title={t('shareLinks.title')} description={t('shareLinks.description')}>
      <div className={cn(SETTINGS_CARD_CLASS, 'gap-3 p-4')}>
        {link && (
          <div className="flex items-center gap-2.5">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate font-mono text-12" title={link.url}>{link.url}</span>
              <span className="text-12 text-[var(--text-tertiary)]">
                {[
                  t(`roles.${link.role}`),
                  t('shareLinks.uses', { count: link.use_count }),
                  link.expires_at
                    ? t('shareLinks.expires', { date: new Date(link.expires_at).toLocaleString(i18n.language) })
                    : t('shareLinks.neverExpires'),
                ].join(' · ')}
              </span>
            </div>
            <Button size="xs" variant="secondary" onClick={() => void copy(link.url)}>
              <Copy size={13} aria-hidden />
              {t('shareLinks.copy')}
            </Button>
            <Button size="xs" variant="secondary" tone="quiet" disabled={busy} onClick={() => void revoke(link.id)}>
              {t('shareLinks.revoke')}
            </Button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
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
          <SelectField
            ariaLabel={t('shareLinks.expiryLabel')}
            className="w-[120px]"
            value={expiry}
            onValueChange={setExpiry}
            options={EXPIRY_HOURS.map((h) => ({ value: h, label: t(`shareLinks.expiry.${h || 'never'}`) }))}
          />
          {/* 和下拉框同高（h-9） */}
          <Button size="lg" variant="secondary" loading={busy} onClick={() => void create()}>
            {link ? t('shareLinks.regenerate') : t('shareLinks.create')}
          </Button>
        </div>
      </div>
    </SettingsSection>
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
  const RoleIcon = ROLE_ICON[member.role];
  return (
    <div role="row" className="flex items-center gap-3 px-4 py-3">
      <ActorAvatar type="member" id={member.user_id} name={member.display_name} avatar={member.avatar} size="lg" />
      {/* Beatrice 的成员数据里没有邮箱，名字下面不放第二行 */}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="truncate text-13 font-medium">{member.display_name}</span>
        {isSelf && (
          <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-12 font-normal text-[var(--text-secondary)]">
            {t('members.you')}
          </span>
        )}
      </div>
      <span className="hidden w-32 shrink-0 text-12 tabular-nums text-[var(--text-tertiary)] md:block">
        {member.created_at ? t('members.joined', { date: new Date(member.created_at).toLocaleDateString(i18n.language) }) : ''}
      </span>
      <span className="flex w-24 shrink-0 items-center gap-1.5 text-13">
        <RoleIcon size={14} strokeWidth={1.8} aria-hidden className="text-[var(--text-secondary)]" />
        {t(`roles.${member.role}`)}
      </span>
      <span className="flex size-7 shrink-0 items-center justify-center">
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
      </span>
    </div>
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
    <SettingsTab>
      {canManage && <AddMember spaceId={spaceId} onAdded={refresh} />}
      {canManage && <ShareLinks spaceId={spaceId} />}
      <SettingsSection
        title={t('members.title', { count: members.length })}
        action={(
          <div className="relative w-full sm:w-56">
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
            <Input className="w-full" inputClassName="pl-8" value={query} onChange={setQuery}
              placeholder={t('members.filterPlaceholder')} ariaLabel={t('members.filterPlaceholder')} />
          </div>
        )}
      >
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
          {visible.map((m) => (
            <MemberRow key={m.user_id} member={m} isSelf={m.user_id === myId} canManage={canManage}
              isOwner={isOwner} onChange={(member, role) => void change(member, role)} />
          ))}
          {visible.length === 0 && <p className="px-4 py-6 text-center text-13 text-[var(--text-tertiary)]">{t('members.noMatches')}</p>}
        </div>
      </SettingsSection>
    </SettingsTab>
  );
}
