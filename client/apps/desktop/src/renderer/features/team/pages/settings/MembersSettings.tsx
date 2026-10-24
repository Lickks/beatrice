/**
 * 设置·成员（照 Multica members-tab）：成员表（名字、角色、加入时间）。owner/admin 从现有真人用户里
 * 搜索添加（admin/member）、改角色、移除；涉及 owner 的操作只有 owner 能做，自己那行不给菜单。
 * 没有邮件邀请：Beatrice 的用户都由管理员建好。
 */
import { MoreHorizontal, UserPlus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { toast } from '@/lib/toast';

import { teamApi } from '../../api';
import { useTeamSpaceId } from '../../nav';
import { spaceErrorText } from '../../spaces/spaceForm';
import { useSpace, type SpaceMember, type SpaceRole } from '../../spaces/useSpace';

interface Candidate {
  user_id: string;
  username: string;
  display_name: string;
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
    <div className="flex flex-col gap-3 rounded-lg border border-[var(--border-default)] p-4">
      <div className="text-13 font-medium">{t('members.addTitle')}</div>
      <div className="flex flex-wrap items-center gap-2">
        <Input className="min-w-0 flex-1" value={q} onChange={setQ} placeholder={t('members.searchPlaceholder')}
          ariaLabel={t('members.searchPlaceholder')} />
        <SegmentedControl
          aria-label={t('members.roleLabel')}
          value={role}
          onValueChange={setRole}
          options={[
            { value: 'member', label: t('roles.member') },
            { value: 'admin', label: t('roles.admin') },
          ]}
        />
      </div>
      <ul className="max-h-60 overflow-auto">
        {found.length === 0 && <li className="py-2 text-13 text-muted-foreground">{t('members.noCandidates')}</li>}
        {found.map((c) => (
          <li key={c.user_id} className="flex items-center gap-2 py-1.5">
            <span className="min-w-0 flex-1 truncate text-13">
              {c.display_name} <span className="text-muted-foreground">@{c.username}</span>
            </span>
            <Button size="xs" variant="secondary" loading={adding === c.user_id} disabled={adding !== null}
              onClick={() => void add(c)}>
              {t('members.add')}
            </Button>
          </li>
        ))}
      </ul>
    </div>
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
  const roles = ROLES.filter((r) => r !== member.role && (r !== 'owner' || isOwner));
  return (
    <tr className="border-b border-[var(--border-default)] last:border-0">
      <td className="py-2 pr-2">
        <div className="text-13">
          {member.display_name}
          {isSelf && <span className="ml-1.5 text-12 text-muted-foreground">{t('members.you')}</span>}
        </div>
        <div className="text-12 text-muted-foreground">@{member.username}</div>
      </td>
      <td className="py-2 pr-2 text-13">{t(`roles.${member.role}`)}</td>
      <td className="py-2 pr-2 text-12 text-muted-foreground">
        {member.created_at ? new Date(member.created_at).toLocaleDateString(i18n.language) : ''}
      </td>
      <td className="w-10 py-2 text-right">
        {editable && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="xs" variant="secondary" tone="quiet" compact
                aria-label={t('members.actions', { name: member.display_name })}>
                <MoreHorizontal size={14} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {roles.map((r) => (
                <DropdownMenuItem key={r} onSelect={() => onChange(member, r)}>
                  {t('members.setRole', { role: t(`roles.${r}`) })}
                </DropdownMenuItem>
              ))}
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
  const { space, members, myUsername, refresh } = useSpace(spaceId);
  const [adding, setAdding] = useState(false);
  if (!space) return null;

  const canManage = space.role === 'owner' || space.role === 'admin';
  const isOwner = space.role === 'owner';
  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}/members`;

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
    <div className="mx-auto flex max-w-2xl flex-col gap-4 p-6">
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-sm font-medium">{t('members.title', { count: members.length })}</h2>
        {canManage && (
          <Button size="sm" variant={adding ? 'secondary' : 'primary'} onClick={() => setAdding(!adding)}>
            <UserPlus size={14} className="mr-1" />
            {t('members.addTitle')}
          </Button>
        )}
      </div>
      {!canManage && <p className="text-13 text-muted-foreground">{t('members.readOnly')}</p>}
      {canManage && adding && <AddMember spaceId={spaceId} onAdded={refresh} />}
      <table className="w-full">
        <thead>
          <tr className="border-b border-[var(--border-default)] text-left text-12 text-muted-foreground">
            <th className="py-2 font-normal">{t('members.colName')}</th>
            <th className="py-2 font-normal">{t('members.colRole')}</th>
            <th className="py-2 font-normal">{t('members.colJoined')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {members.map((m) => (
            <MemberRow key={m.user_id} member={m} isSelf={m.username === myUsername} canManage={canManage}
              isOwner={isOwner} onChange={(member, role) => void change(member, role)} />
          ))}
        </tbody>
      </table>
    </div>
  );
}
