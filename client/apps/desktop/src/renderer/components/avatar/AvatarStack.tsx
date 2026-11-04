/**
 * 叠放的一排头像（成员列、订阅者、正在处理的员工……），人数多时末尾跟一个同形的「+N」。
 *
 * 相邻两个之间不靠描边分开：描边颜色只能写死成某个底色，放到悬停行、选中行、弹层上就对不上，成了一圈框。
 * 这里在被压住的那个头像上挖掉「后一个头像外扩一道缝」的形状，缝里露出的是后面真实的底色。
 */
import { Children, isValidElement, type ReactNode } from 'react';

import { cn } from '@/lib/utils';

import { AVATAR_SIZE_PX, avatarRadius, type AvatarSize } from './Avatar';

/** 被压住的头像的遮罩：整块减去后一个头像（左移 overlap、四周外扩 gap 的圆角方形） */
export function stackMask(px: number, overlap: number, gap: number): string {
  const r = parseInt(avatarRadius(px)) + gap;
  const x = px - overlap - gap;
  const y = -gap;
  const s = px + 2 * gap;
  const hole =
    `M${x + r} ${y}H${x + s - r}A${r} ${r} 0 0 1 ${x + s} ${y + r}V${y + s - r}A${r} ${r} 0 0 1 ${x + s - r} ${y + s}` +
    `H${x + r}A${r} ${r} 0 0 1 ${x} ${y + s - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${px}' height='${px}'><path fill-rule='evenodd' d='M0 0H${px}V${px}H0Z${hole}'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export function AvatarStack({
  size,
  more = 0,
  className,
  children,
}: {
  /** 和里面头像的档位一致 */
  size: AvatarSize;
  /** 没显示出来的人数，大于 0 时末尾加「+N」 */
  more?: number;
  className?: string;
  children: ReactNode;
}) {
  const px = AVATAR_SIZE_PX[size];
  const overlap = Math.round(px / 4);
  const gap = px < 20 ? 1 : 2;
  const mask = stackMask(px, overlap, gap);
  const items = Children.toArray(children);
  if (more > 0) {
    items.push(
      <span
        key="more"
        className="inline-flex items-center justify-center bg-[var(--surface-chip)] px-0.5 text-[10px] font-medium tabular-nums text-[var(--text-secondary)]"
        style={{ height: px, minWidth: px, borderRadius: avatarRadius(px) }}
        data-avatar-more
      >
        +{more}
      </span>,
    );
  }
  return (
    <span className={cn('inline-flex shrink-0 items-center', className)} data-avatar-stack>
      {items.map((item, i) => (
        // 字号归零：头像外面可能还包着 inline 的悬停卡触发器，不让行高把盒子撑得比头像高，遮罩才对得齐
        <span
          key={(isValidElement(item) && item.key) || i}
          className="relative inline-flex shrink-0 text-[0px] leading-none [mask-repeat:no-repeat]"
          style={{ marginLeft: i ? -overlap : undefined, maskImage: i < items.length - 1 ? mask : undefined }}
        >
          {item}
        </span>
      ))}
    </span>
  );
}
