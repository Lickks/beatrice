/**
 * 数字员工头像：`icon:<名>` 是预设图标，`data:image/...` 是上传的图片，空串退回名字首字。
 */
import { Bot, Code2, FileText, Rocket, Search, Shield, Sparkles, Wrench, type LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';

export const AVATAR_ICONS: Record<string, LucideIcon> = {
  bot: Bot,
  sparkles: Sparkles,
  code: Code2,
  wrench: Wrench,
  search: Search,
  file: FileText,
  shield: Shield,
  rocket: Rocket,
};

export function EmployeeAvatar({ avatar, name, size = 28 }: { avatar: string; name: string; size?: number }) {
  const box = cn(
    'flex shrink-0 items-center justify-center overflow-hidden rounded-md bg-[var(--surface-chip)] text-[var(--text-secondary)]',
  );
  const style = { width: size, height: size };
  if (avatar.startsWith('data:image/')) {
    return <img src={avatar} alt="" className={cn(box, 'object-cover')} style={style} />;
  }
  const Icon = avatar.startsWith('icon:') ? AVATAR_ICONS[avatar.slice(5)] : undefined;
  return (
    <span className={box} style={style} aria-hidden>
      {Icon ? (
        <Icon size={Math.round(size * 0.6)} strokeWidth={1.8} />
      ) : (
        <span className="text-xs font-medium">{(name.trim()[0] ?? '?').toUpperCase()}</span>
      )}
    </span>
  );
}
