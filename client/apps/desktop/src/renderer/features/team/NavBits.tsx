/**
 * Team 左侧导航、切换器、命令面板共用的小件：导航行样式（与 Solo SidebarTopNav 同款胶囊行）、
 * 未读数徽标、空间头像。
 */
import { User } from 'lucide-react';
import { useEffect, useState } from 'react';

import { cn } from '@/lib/utils';

import type { TeamSpace } from './useTeamSpaces';

export const NAV_ROW_CLASS =
  'flex h-8 w-full items-center gap-2.5 rounded-full px-3 text-sm font-normal text-[var(--sidebar-nav-text)] transition-colors hover:bg-sidebar-item-hover';
export const NAV_ROW_ACTIVE_CLASS =
  'bg-sidebar-item-active font-medium text-sidebar-item-active-foreground shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)] hover:bg-sidebar-item-active';

/**
 * 未读数徽标：实心胶囊，强调色底（同 CTA 按钮）。放在选中行上时 `inverted` 反过来用行的前景色当底、
 * 行底色当字，对比度跟行文字一样。0 不显示，超过 `max`（默认 99）显示 `max+`。
 */
export function UnreadBadge({
  count,
  inverted = false,
  max = 99,
  className,
}: {
  count: number;
  inverted?: boolean;
  max?: number;
  className?: string;
}) {
  if (!(count > 0)) return null;
  return (
    <span
      className={cn(
        'inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1.5 text-11 font-semibold leading-none tabular-nums',
        inverted
          ? 'bg-[var(--sidebar-item-active-foreground)] text-sidebar-item-active'
          : 'bg-[var(--accent-cta-bg-pure)] text-[var(--accent-pure-cta-fg)]',
        className,
      )}
    >
      {count > max ? `${max}+` : count}
    </span>
  );
}

/** 空间设置页大头像的底色：都压得够深，白字看得清。 */
const SPACE_COLORS = ['#c2410c', '#b45309', '#15803d', '#0f766e', '#1d4ed8', '#6d28d9', '#be185d', '#475569'];

/** 按空间 id 稳定取色，同名首字母的空间也分得开。 */
export function spaceColor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) | 0;
  return SPACE_COLORS[Math.abs(h) % SPACE_COLORS.length];
}

/** 切换器里的头像：圆形、中性底色加细描边，和账号栏头像同一套颜色；空间有自定义图标就显示图标，否则显示首字。 */
const AVATAR_CLASS =
  'flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-full border border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)] text-11 font-semibold text-[var(--sidebar-user-card-text)]';

export function SpaceAvatar({ space }: { space: Pick<TeamSpace, 'id' | 'name' | 'icon'> }) {
  return (
    <span aria-hidden className={AVATAR_CLASS}>
      {space.icon || space.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** 「个人」那一项用登录账号的头像：有头像图用图，没有用名字首字，没登录用人形图标。 */
export function UserAvatar({ name, avatar }: { name?: string; avatar?: string | null }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [avatar]);
  if (avatar && !broken) {
    return <img aria-hidden alt="" src={avatar} className="size-5 shrink-0 rounded-full object-cover" onError={() => setBroken(true)} />;
  }
  return (
    <span aria-hidden className={AVATAR_CLASS}>
      {name ? name.slice(0, 1).toUpperCase() : <User size={12} strokeWidth={2} />}
    </span>
  );
}
