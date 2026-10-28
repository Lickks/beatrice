/**
 * 演员头像：真人用本人在「个人资料」里设的头像（`avatar`，不给就按 id 从团队空间字典里找），没有时取名字首字；
 * 数字员工用机器人图标，系统用齿轮。给了真人 / 数字员工 id 时照 Multica 点头像进详情，`hoverCard` 再加悬停资料卡。
 */
import { Bot, Cog } from 'lucide-react';

import { cn } from '@/lib/utils';

import { useIssueCatalog } from '../issues/catalog';
import {
  EmployeeHoverCard,
  EmployeeLink,
  MemberHoverCard,
  MemberLink,
} from '../members/MemberBits';

export function ActorAvatar({
  type,
  name,
  id,
  avatar,
  hoverCard,
  size = 'md',
  className,
}: {
  type: string | null | undefined;
  name: string;
  id?: string | null;
  avatar?: string;
  hoverCard?: boolean;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const catalog = useIssueCatalog();
  const box = { sm: 'size-5 text-10', md: 'size-6 text-11', lg: 'size-8 text-12' }[size];
  const icon = { sm: 11, md: 13, lg: 16 }[size];
  const human = type !== 'employee' && type !== 'squad' && type !== 'system' && Boolean(name);
  const image = human
    ? (avatar ?? catalog.members?.find((m) => m.user_id === id)?.avatar ?? '')
    : '';
  const face = (
    <span
      title={name || undefined}
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-sidebar-item-active font-medium text-sidebar-item-active-foreground',
        box,
        className,
      )}
    >
      {image.startsWith('data:image/') ? (
        <img src={image} alt="" className="h-full w-full object-cover" />
      ) : type === 'employee' ? (
        <Bot size={icon} strokeWidth={1.8} />
      ) : type === 'system' || !name ? (
        <Cog size={icon} strokeWidth={1.8} />
      ) : (
        name.slice(0, 1).toUpperCase()
      )}
    </span>
  );
  if (type === 'employee' && id) {
    const linked = <EmployeeLink employeeId={id}>{face}</EmployeeLink>;
    return hoverCard ? <EmployeeHoverCard employeeId={id}>{linked}</EmployeeHoverCard> : linked;
  }
  if (!human || !id) return face;
  const linked = <MemberLink userId={id}>{face}</MemberLink>;
  return hoverCard ? <MemberHoverCard userId={id}>{linked}</MemberHoverCard> : linked;
}
