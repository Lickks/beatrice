/**
 * Team 里所有头像的唯一画法（成员、数字员工、小队、系统）。
 *
 * - 形状表示身份：人是圆形；数字员工、小队、系统是圆角方形，圆角取边长的 22%，所以 16px 和 56px 是同一个形。
 *   这和 Multica「一律圆形」不同（ADR-0024），因为头像库的图人物偏左、按方形构图，套圆框会裁掉头发、右侧留空。
 * - 尺寸只有 6 档（照 Multica 的语义档位），调用点写档位不写像素。
 * - 兜底：数字员工按名字取头像库里的一张，成员取名字首字，小队是人群图标（或存的 emoji / 文字），系统是齿轮。
 *   图片加载失败也落到兜底。
 */
import { Cog, Users } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

import { cn } from '@/lib/utils';

import { fallbackPreset, presetOf } from './library';

export type AvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl';
export type AvatarKind = 'member' | 'employee' | 'squad' | 'system';

/** xs 行内芯片 · sm 列表行 · md 消息 · lg 卡片 / 资料卡 · xl 页面标题 · 2xl 详情主头像 / 编辑入口 */
export const AVATAR_SIZE_PX: Record<AvatarSize, number> = { xs: 16, sm: 20, md: 24, lg: 32, xl: 40, '2xl': 56 };

export function avatarRadius(kind: AvatarKind, px: number): string {
  return kind === 'member' ? '9999px' : `${Math.round(px * 0.22)}px`;
}

const IMAGE_RE = /^(data:image\/|https?:\/\/)/;

function uploadedImage(avatar: string | null | undefined): string | undefined {
  return avatar && IMAGE_RE.test(avatar) ? avatar : undefined;
}

/** 这个头像实际显示的图片地址；首字 / 图标兜底时为 undefined（看大图只对有图的开放） */
export function avatarImage(kind: AvatarKind, avatar: string | null | undefined, name: string): string | undefined {
  return uploadedImage(avatar) ?? (kind === 'employee' ? (presetOf(avatar) ?? fallbackPreset(name)).url : undefined);
}

/** 按像素画的头像面（选择器预览、看大图用）；页面上一律用 {@link Avatar} 的档位 */
export function AvatarFace({
  kind,
  name,
  avatar,
  px,
  className,
  children,
}: {
  kind: AvatarKind;
  name: string;
  avatar?: string | null;
  px: number;
  className?: string;
  children?: ReactNode;
}) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [avatar]);
  const uploaded = broken ? undefined : uploadedImage(avatar);
  // 没有上传的图（或加载失败）的数字员工：存的预设，库里没有就按名字取一张
  const preset = kind === 'employee' && !uploaded ? (presetOf(avatar) ?? fallbackPreset(name)) : undefined;
  const shown = uploaded ?? preset?.url;
  const radius = avatarRadius(kind, px);
  return (
    <span
      aria-hidden
      data-avatar={kind}
      data-avatar-preset={preset?.key}
      className={cn('relative inline-flex shrink-0', className)}
      style={{ width: px, height: px, borderRadius: radius }}
    >
      <span
        className="flex size-full items-center justify-center overflow-hidden bg-[var(--surface-chip)] font-medium text-[var(--text-secondary)]"
        style={{ borderRadius: radius, fontSize: Math.max(9, Math.round(px * 0.45)) }}
      >
        {shown ? (
          <img src={shown} alt="" className="size-full object-cover" onError={() => setBroken(true)} />
        ) : kind === 'squad' ? (
          avatar && !IMAGE_RE.test(avatar) ? avatar : <Users size={Math.round(px * 0.55)} strokeWidth={1.75} />
        ) : kind === 'system' ? (
          <Cog size={Math.round(px * 0.55)} strokeWidth={1.8} />
        ) : (
          (name || '?').slice(0, 1).toUpperCase()
        )}
      </span>
      {children}
    </span>
  );
}

export function Avatar({
  kind,
  name,
  avatar,
  size = 'sm',
  className,
  children,
}: {
  kind: AvatarKind;
  name: string;
  avatar?: string | null;
  size?: AvatarSize;
  className?: string;
  /** 叠在头像上的东西（工作中绿点这类），不被裁切 */
  children?: ReactNode;
}) {
  return (
    <AvatarFace kind={kind} name={name} avatar={avatar} px={AVATAR_SIZE_PX[size]} className={className}>
      {children}
    </AvatarFace>
  );
}
