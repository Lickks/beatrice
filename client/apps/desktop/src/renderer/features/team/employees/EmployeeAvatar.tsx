/**
 * 数字员工头像：`icon:<名>` 是预设图标，`data:image/...` 是上传的图片；没设时按名字从图标组里取一个、配一个底色，
 * 同前缀的名字（acc-ux-…）也长得不一样。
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

const ICON_KEYS = Object.keys(AVATAR_ICONS);
/** 色相表：间隔够大，相邻两个一眼分得开 */
const HUES = [212, 152, 28, 280, 350, 190, 48, 252];

/** 没设头像时按名字取的图标和色相（整串名字参与，前缀相同也会散开）。 */
export function avatarFallback(name: string): { icon: string; hue: number } {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return { icon: ICON_KEYS[h % ICON_KEYS.length], hue: HUES[Math.floor(h / ICON_KEYS.length) % HUES.length] };
}

export function EmployeeAvatar({ avatar, name, size = 28 }: { avatar: string; name: string; size?: number }) {
  const box = 'flex shrink-0 items-center justify-center overflow-hidden rounded-md';
  if (avatar.startsWith('data:image/')) {
    return <img src={avatar} alt="" className={cn(box, 'object-cover')} style={{ width: size, height: size }} />;
  }
  const preset = avatar.startsWith('icon:') ? AVATAR_ICONS[avatar.slice(5)] : undefined;
  const fallback = avatarFallback(name);
  const Icon = preset ?? AVATAR_ICONS[fallback.icon];
  const style = preset
    ? { width: size, height: size }
    : { width: size, height: size, background: `hsl(${fallback.hue} 70% 55% / 0.18)`, color: `hsl(${fallback.hue} 55% 48%)` };
  return (
    <span
      className={cn(box, preset && 'bg-[var(--surface-chip)] text-[var(--text-secondary)]')}
      style={style}
      aria-hidden
      data-avatar-fallback={preset ? undefined : fallback.icon}
    >
      <Icon size={Math.round(size * 0.6)} strokeWidth={1.8} />
    </span>
  );
}
