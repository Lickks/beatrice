/**
 * 任务、评论、收件箱、列表里出现的「谁」：成员 / 数字员工 / 小队 / 系统。画法交给 {@link Avatar}；
 * 这里只负责按 id（没有 id 时按名字）从团队空间字典里找头像，`working` 时右下角加绿点（正在这个任务上运行），
 * 给了成员 / 数字员工 id 时照 Multica 点头像进详情（在按钮、菜单项里时让给外层控件），`hoverCard` 再加悬停资料卡。
 */
import { useIssueCatalog } from '../issues/catalog';
import { EmployeeHoverCard, EmployeeLink, MemberHoverCard, MemberLink } from '../members/MemberBits';
import { Avatar, type AvatarKind, type AvatarSize } from '@/components/avatar/Avatar';

export function ActorAvatar({
  name,
  type,
  id,
  avatar,
  working,
  hoverCard,
  size = 'xs',
  className,
}: {
  name: string;
  /** `member`（不给也按成员）/ `employee` / `squad` / `system` */
  type?: string | null;
  /** 成员 / 数字员工 id（不给就按名字找头像） */
  id?: string | null;
  /** 已经拿到的头像；不给就从团队空间字典里找 */
  avatar?: string | null;
  working?: boolean;
  /** 成员 / 数字员工头像悬停弹资料卡（照 Multica enableHoverCard：评论作者、负责人、列表行、收件箱） */
  hoverCard?: boolean;
  size?: AvatarSize;
  className?: string;
}) {
  const catalog = useIssueCatalog();
  const kind: AvatarKind =
    type === 'employee' ? 'employee' : type === 'squad' ? 'squad' : type === 'system' || !name ? 'system' : 'member';
  const resolved =
    avatar ??
    (kind === 'employee'
      ? catalog.employees.find((e) => (id ? e.id === id : e.name === name))?.avatar
      : kind === 'member'
        ? catalog.members?.find((m) => (id ? m.user_id === id : (m.display_name || m.username) === name))?.avatar
        : undefined);
  const face = (
    <Avatar kind={kind} name={name} avatar={resolved} size={size} className={className}>
      {working && (
        <span
          className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full border border-[var(--surface-elevated)] bg-[var(--diff-add-fg)]"
          data-working
        />
      )}
    </Avatar>
  );
  if (kind === 'employee' && id) {
    const linked = <EmployeeLink employeeId={id}>{face}</EmployeeLink>;
    return hoverCard ? <EmployeeHoverCard employeeId={id}>{linked}</EmployeeHoverCard> : linked;
  }
  if (kind !== 'member' || !id) return face;
  const linked = <MemberLink userId={id}>{face}</MemberLink>;
  return hoverCard ? <MemberHoverCard userId={id}>{linked}</MemberHoverCard> : linked;
}
