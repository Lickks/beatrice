/**
 * 真人成员的头像、点进详情、悬停资料卡（照 Multica common/actor-avatar 的 profileLink、MemberAvatarHoverCard 和
 * members/member-profile-card）。数据都从团队空间字典（IssueCatalog）取：成员名册带头像，数字员工带所有者。
 *
 *   <MemberLink userId={id}><img …/></MemberLink>           // 点头像进成员详情；在按钮、菜单项、选项里时让给外层
 *   <MemberHoverCard userId={id}>{avatar}</MemberHoverCard>  // 停 0.5 秒弹资料卡：头像、名字、角色、名下数字员工
 */
import { Crown, Shield, User, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext, useNavigate } from 'react-router-dom';

import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import { useIssueCatalog } from '../issues/catalog';
import type { TeamMember } from '../issues/types';
import { teamPath, useTeamSpaceId } from '../nav';

type Role = TeamMember['role'];

export const memberPath = (spaceId: string, userId: string) => teamPath(spaceId, `members/${encodeURIComponent(userId)}`);

/** 头像在这些控件里时，点击归外层控件（照 Multica PROFILE_LINK_CONTROL_SELECTOR） */
const CONTROL_SELECTOR = 'button, [role^="menuitem"], [role="option"], [role="tab"], [role="link"], [role="combobox"]';

/** 圆形头像：有 Server 上的头像就用图，没有用名字首字 */
export function MemberFace({ avatar, name, className }: { avatar?: string; name: string; className?: string }) {
  return avatar?.startsWith('data:image/') ? (
    <img src={avatar} alt="" aria-hidden className={cn('shrink-0 rounded-full object-cover', className)} />
  ) : (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] font-medium text-[var(--text-secondary)]',
        className,
      )}
    >
      {(name || '?').slice(0, 1).toUpperCase()}
    </span>
  );
}

export function MemberLink({ userId, children }: { userId: string; children: ReactNode }) {
  // 没有路由（单测、路由外的弹层）就只是头像
  return useInRouterContext() ? <MemberLinkIn userId={userId}>{children}</MemberLinkIn> : <>{children}</>;
}

function MemberLinkIn({ userId, children }: { userId: string; children: ReactNode }) {
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  if (!spaceId) return <>{children}</>;
  const go = (e: React.SyntheticEvent<HTMLElement>) => {
    if (e.currentTarget.parentElement?.closest(CONTROL_SELECTOR)) return;
    e.preventDefault();
    e.stopPropagation();
    navigate(memberPath(spaceId, userId));
  };
  return (
    <span
      role="link"
      tabIndex={-1}
      data-member-link={userId}
      className="inline-flex shrink-0 cursor-pointer rounded-full"
      onClick={go}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && go(e)}
    >
      {children}
    </span>
  );
}

/** 悬停资料卡：指针停 0.5 秒打开，移出头像和卡片 0.15 秒后收起；卡片不抢焦点 */
export function MemberHoverCard({ userId, children }: { userId: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const later = (next: boolean, ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(next), ms);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <span className="inline-flex shrink-0" onPointerEnter={() => later(true, 500)} onPointerLeave={() => later(false, 150)}>
          {children}
        </span>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className="w-72 p-3"
        data-testid="member-hover-card"
        onOpenAutoFocus={(e) => e.preventDefault()}
        onPointerEnter={() => window.clearTimeout(timer.current)}
        onPointerLeave={() => later(false, 150)}
      >
        <MemberProfileCard userId={userId} />
      </PopoverContent>
    </Popover>
  );
}

const ROLE_ICON: Record<Role, LucideIcon> = { owner: Crown, admin: Shield, member: User };

/** 角色徽标：图标 + 名称（照 Multica members-tab 的 role badge） */
export function RoleBadge({ role, className }: { role: Role; className?: string }) {
  const { t } = useTranslation('teamSpaces');
  const Icon = ROLE_ICON[role] ?? User;
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-13 font-medium text-[var(--text-primary)]',
        className,
      )}
    >
      <Icon size={13} strokeWidth={1.8} aria-hidden />
      {t(`roles.${role}`)}
    </span>
  );
}

/** 他名下没归档的数字员工，按名字排（Multica 按近 30 天运行数排，我们的字典里没有运行数） */
export function useOwnedEmployees(userId: string) {
  const catalog = useIssueCatalog();
  return catalog.employees
    .filter((e) => e.owner_id === userId && !e.archived_at)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 资料卡（照 Multica MemberProfileCard）：头像、名字、角色；名下有数字员工时列前两个，其余写「另有 N 个」 */
export function MemberProfileCard({ userId }: { userId: string }) {
  const { t } = useTranslation('teamSpaces');
  const catalog = useIssueCatalog();
  const member = catalog.members.find((m) => m.user_id === userId);
  const owned = useOwnedEmployees(userId);
  const inRouter = useInRouterContext();
  if (!member) {
    return <p className="text-12 text-[var(--text-secondary)]">{catalog.loaded ? t('member.unavailable') : '…'}</p>;
  }
  const name = member.display_name || member.username;
  const visible = owned.slice(0, 2);
  return (
    <div className="flex flex-col gap-3 text-left">
      <div className="flex items-center gap-3">
        <MemberFace avatar={member.avatar} name={name} className="h-10 w-10 text-15" />
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-13 font-semibold text-[var(--text-primary)]">{name}</span>
          <RoleBadge role={member.role} className="px-1.5 text-11" />
        </div>
      </div>
      {owned.length > 0 && (
        <div className="flex flex-col gap-1.5 text-12">
          <span className="text-[var(--text-secondary)]">{t('member.employees', { count: owned.length })}</span>
          <div className="flex flex-col gap-0.5">
            {visible.map((e) =>
              inRouter ? (
                <OwnedEmployeeRow key={e.id} employee={e} />
              ) : (
                <div key={e.id} className="flex items-start gap-2 py-1">
                  <OwnedEmployeeBody employee={e} />
                </div>
              ),
            )}
            {owned.length > visible.length && (
              <span className="text-[var(--text-secondary)]">{t('member.moreEmployees', { count: owned.length - visible.length })}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

type Owned = ReturnType<typeof useOwnedEmployees>[number];

function OwnedEmployeeBody({ employee }: { employee: Owned }) {
  return (
    <>
      <EmployeeAvatar avatar={employee.avatar} name={employee.name} size={18} />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-[var(--text-primary)]">{employee.name}</span>
        {employee.description && <span className="block truncate text-[var(--text-secondary)]">{employee.description}</span>}
      </span>
    </>
  );
}

function OwnedEmployeeRow({ employee }: { employee: Owned }) {
  const { t } = useTranslation('teamSpaces');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  return (
    <button
      type="button"
      className="group -mx-1 flex items-start gap-2 rounded-md px-1 py-1 text-left hover:bg-[var(--surface-hover)]"
      onClick={() => navigate(teamPath(spaceId, `employees/${encodeURIComponent(employee.id)}`))}
    >
      <OwnedEmployeeBody employee={employee} />
      <span aria-hidden className="shrink-0 text-[var(--text-secondary)] opacity-0 group-hover:opacity-100">
        {t('member.detailLink')}
      </span>
    </button>
  );
}
