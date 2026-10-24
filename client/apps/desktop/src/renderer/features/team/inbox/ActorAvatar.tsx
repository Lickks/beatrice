/** 演员头像：真人取名字首字，数字员工用机器人图标，系统用齿轮。 */
import { Bot, Cog } from 'lucide-react';

import { cn } from '@/lib/utils';

export function ActorAvatar({
  type,
  name,
  size = 'md',
  className,
}: {
  type: string | null | undefined;
  name: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const box = { sm: 'size-5 text-10', md: 'size-6 text-11', lg: 'size-8 text-12' }[size];
  const icon = { sm: 11, md: 13, lg: 16 }[size];
  return (
    <span
      title={name || undefined}
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full bg-sidebar-item-active font-medium text-sidebar-item-active-foreground',
        box,
        className,
      )}
    >
      {type === 'employee' ? (
        <Bot size={icon} strokeWidth={1.8} />
      ) : type === 'system' || !name ? (
        <Cog size={icon} strokeWidth={1.8} />
      ) : (
        name.slice(0, 1).toUpperCase()
      )}
    </span>
  );
}
