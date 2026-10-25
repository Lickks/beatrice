/**
 * 小队头像：data: 或 http(s) 图片直接显示，其余当作 emoji / 文字，没设时是人群图标（照 Multica）。
 * 成员 / 数字员工的头像用 issues/pickers 的 ActorAvatar。
 */
import { Users } from 'lucide-react';

import { cn } from '@/lib/utils';

export function SquadAvatar({ avatar, name, size = 24, className }: {
  avatar: string;
  name: string;
  size?: number;
  className?: string;
}) {
  const box = cn('inline-flex shrink-0 items-center justify-center overflow-hidden rounded-md bg-[var(--surface-chip)]',
    className);
  const style = { width: size, height: size, fontSize: Math.round(size * 0.5) };
  if (/^(data:image\/|https?:\/\/)/.test(avatar)) {
    return <img src={avatar} alt="" title={name} className={cn(box, 'object-cover')} style={style} />;
  }
  return (
    <span className={cn(box, 'text-[var(--text-secondary)]')} style={style} title={name} aria-hidden>
      {avatar || <Users size={Math.round(size * 0.55)} strokeWidth={1.75} />}
    </span>
  );
}

/** 选图片 → 缩到 128px 的 data URL 存进小队（avatar 是文本列，不另存文件）。 */
export function readAvatarFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('invalid image'));
      img.onload = () => {
        const scale = Math.min(1, 128 / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/png'));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}
