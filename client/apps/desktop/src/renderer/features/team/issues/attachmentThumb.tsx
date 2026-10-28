/**
 * 图片附件的缩略图按钮。画在 background-image 上而不是 <img>：应用里「看大图」的唯一 <img> 是看图层里那张，
 * 缩略图不该和它混在一起（也不该被当成可拖走、可另存的图）。读不到 / 解不出来时画 fallback（普通文件卡片）。
 */
import { cn } from '@/lib/utils';

import type { Thumb } from './attachmentMedia';
import type { PreviewFile } from './previewKind';

/** 原位铺开的最大框（评论、对话里的图）和待发条上的方块边长 */
const INLINE_MAX = { width: 320, height: 200 };
const INLINE_MIN = 64;
const CHIP_SIZE = 44;

export function ImageThumb({
  file,
  thumb,
  innerRef,
  variant,
  onOpen,
  className,
}: {
  file: Pick<PreviewFile, 'filename'>;
  /** `useImageThumb` 的结果；failed 时由调用方改画文件卡片，不会走到这里 */
  thumb: Thumb;
  innerRef: (el: Element | null) => void;
  /** inline：按图的比例铺开；chip：固定方块（待发条） */
  variant: 'inline' | 'chip';
  onOpen: () => void;
  className?: string;
}) {
  const ready = thumb.state === 'ready';
  let size: { width: number; height: number };
  if (variant === 'chip') size = { width: CHIP_SIZE, height: CHIP_SIZE };
  else if (thumb.state === 'ready') {
    const scale = Math.min(1, INLINE_MAX.width / thumb.width, INLINE_MAX.height / thumb.height);
    size = {
      width: Math.max(INLINE_MIN, Math.round(thumb.width * scale)),
      height: Math.max(INLINE_MIN, Math.round(thumb.height * scale)),
    };
  } else size = { width: 160, height: 100 };
  return (
    <button
      ref={innerRef}
      type="button"
      aria-label={file.filename}
      title={file.filename}
      data-thumb={thumb.state}
      onClick={onOpen}
      className={cn(
        'block shrink-0 overflow-hidden rounded-md border border-[var(--border-default)] bg-[var(--surface-chip)] bg-center bg-no-repeat hover:opacity-90',
        variant === 'chip' ? 'bg-cover' : 'bg-contain',
        !ready && 'animate-pulse',
        className,
      )}
      style={{ ...size, backgroundImage: thumb.state === 'ready' ? `url("${thumb.url}")` : undefined }}
    />
  );
}
