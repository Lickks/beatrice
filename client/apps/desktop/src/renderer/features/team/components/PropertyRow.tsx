/**
 * 右侧属性栏的「标签列 + 值列」两列行（照 Multica PropRow，和任务详情 IssueProperties 的行同一套）：
 * `PropertyGrid` 定两列，标签列按最长标签自动撑开；`PropertyRow` 用 subgrid 接这两列，整行悬停高亮。
 *
 *   <PropertyGrid>
 *     <PropertyRow label="创建者">…</PropertyRow>
 *   </PropertyGrid>
 */
import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

export function PropertyGrid({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 pl-2', className)}>{children}</div>;
}

/** `top`：值会换成多行时，标签和第一行对齐，不悬在中间 */
export function PropertyRow({ label, children, top }: { label: ReactNode; children: ReactNode; top?: boolean }) {
  return (
    <div
      className={cn(
        '-mx-2 col-span-2 grid min-h-8 grid-cols-subgrid rounded-md px-2 transition-colors hover:bg-[var(--surface-hover)]',
        top ? 'items-start' : 'items-center',
      )}
    >
      <span className={cn('min-w-0 text-xs text-[var(--text-secondary)]', top && 'pt-2')}>{label}</span>
      <div className="flex min-w-0 items-center text-xs [&_button]:text-xs [&_input]:text-xs">{children}</div>
    </div>
  );
}

/** 虚线框空态（照 Multica 属性区的 dashed 空态） */
export function DashedEmpty({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-[var(--border-default)] px-3 py-4 text-center text-xs text-[var(--text-secondary)]">
      {children}
    </div>
  );
}
