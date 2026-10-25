/**
 * 项目页面共用的小控件：模态框、带标签的字段、进度条、属性行、长地址按「/」换行（选择器在 ./pickers）。
 * NativeSelect 只给团队设置页的代码设置用。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Fragment, type ReactNode, type SelectHTMLAttributes } from 'react';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

export function ProjectDialog({
  open,
  onOpenChange,
  title,
  children,
  footer,
  width = 480,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[calc(100vh-64px)] max-w-[calc(100vw-32px)] flex-col p-4"
          style={{ ...WINDOW_NO_DRAG_STYLE, width }}
          aria-describedby={undefined}
        >
          <Dialog.Title className="text-base font-medium">{title}</Dialog.Title>
          <div className="mt-3 min-h-0 flex-1 overflow-auto">{children}</div>
          {footer && <div className="mt-4 flex justify-end gap-2">{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 带标签的字段；给了 error 就在下面用红字写原因（在说明之前）。 */
export function Field({ label, hint, error, children }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; children: ReactNode }) {
  return (
    <label className="mb-3 block">
      <span className="mb-1 block text-xs text-muted-foreground">{label}</span>
      {children}
      {error && <span className="mt-1 block text-xs text-[var(--error-fg)]">{error}</span>}
      {hint && <span className="mt-1 block text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

export function NativeSelect({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className={cn(
        'h-8 w-full rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-sm',
        className,
      )}
    />
  );
}

/** 进度条：底轨比边框深一级（三级文字色压淡，卡片上也看得清），条和数字左对齐。 */
export function ProgressBar({ done, total, wide = false }: { done: number; total: number; wide?: boolean }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div className="flex items-center gap-2" title={`${done}/${total}`}>
      <div className={cn('h-1.5 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--text-tertiary)_55%,transparent)]', wide ? 'min-w-0 flex-1' : 'w-16 shrink-0')}>
        <div className="h-full rounded-full bg-[var(--accent-cta-bg)]" style={{ width: `${pct}%` }} />
      </div>
      <span className="shrink-0 text-xs tabular-nums text-[var(--text-secondary)]">
        {done}/{total}
      </span>
    </div>
  );
}

/** 属性栏一行「标签：值」（和工作流那一行同宽对齐）。 */
export function PropRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center gap-2 text-13">
      <span className="w-20 shrink-0 text-[var(--text-secondary)]">{label}</span>
      <div className="flex min-w-0 flex-1 items-center">{children}</div>
    </div>
  );
}

/** 长地址 / 路径完整显示：优先在「/」后面换行（不会把仓库名从中间断开），悬停看全文。 */
export function WrapPath({ text, className }: { text: string; className?: string }) {
  const parts = text.split('/');
  return (
    <span className={cn('block break-words', className)} title={text}>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {part}
          {i < parts.length - 1 && (
            <>
              /<wbr />
            </>
          )}
        </Fragment>
      ))}
    </span>
  );
}
