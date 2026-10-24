/**
 * 项目页面共用的小控件：模态框、原生下拉、带标签的字段、状态 / 优先级 / 负责人选择。
 */
import * as Dialog from '@radix-ui/react-dialog';
import type { ReactNode, SelectHTMLAttributes } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

import { type Actor, PROJECT_PRIORITIES, PROJECT_STATUSES } from './model';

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

export function Field({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="mb-3 block">
      <span className="mb-1 block text-xs text-muted-foreground">{label}</span>
      {children}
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

export function DateInput({ value, onChange, ariaLabel }: { value: string | null; onChange: (v: string | null) => void; ariaLabel: string }) {
  return (
    <input
      type="date"
      aria-label={ariaLabel}
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
      className="h-8 w-full rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-sm"
    />
  );
}

export function StatusSelect({ value, onChange, ariaLabel }: { value: string; onChange: (v: string) => void; ariaLabel?: string }) {
  const { t } = useTranslation('teamProjects');
  return (
    <NativeSelect aria-label={ariaLabel ?? t('field.status')} value={value} onChange={(e) => onChange(e.target.value)}>
      {PROJECT_STATUSES.map((s) => (
        <option key={s} value={s}>
          {t(`status.${s}`)}
        </option>
      ))}
    </NativeSelect>
  );
}

export function PrioritySelect({ value, onChange, ariaLabel }: { value: string; onChange: (v: string) => void; ariaLabel?: string }) {
  const { t } = useTranslation('teamProjects');
  return (
    <NativeSelect aria-label={ariaLabel ?? t('field.priority')} value={value} onChange={(e) => onChange(e.target.value)}>
      {PROJECT_PRIORITIES.map((p) => (
        <option key={p} value={p}>
          {t(`priority.${p}`)}
        </option>
      ))}
    </NativeSelect>
  );
}

export function LeadSelect({ actors, value, onChange }: { actors: Actor[]; value: string; onChange: (key: string) => void }) {
  const { t } = useTranslation('teamProjects');
  const group = (type: Actor['type']) => actors.filter((a) => a.type === type);
  return (
    <NativeSelect aria-label={t('field.lead')} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t('lead.none')}</option>
      <optgroup label={t('lead.members')}>
        {group('member').map((a) => (
          <option key={a.id} value={`member:${a.id}`}>
            {a.name}
          </option>
        ))}
      </optgroup>
      <optgroup label={t('lead.employees')}>
        {group('employee').map((a) => (
          <option key={a.id} value={`employee:${a.id}`}>
            {a.name}
          </option>
        ))}
      </optgroup>
    </NativeSelect>
  );
}

export function ProgressBar({ done, total }: { done: number; total: number }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div className="flex items-center gap-2" title={`${done}/${total}`}>
      <div className="h-1.5 w-16 overflow-hidden rounded-full bg-[var(--surface-hover)]">
        <div className="h-full rounded-full bg-[var(--accent-cta-bg)]" style={{ width: `${pct}%` }} />
      </div>
      <span className="text-xs tabular-nums text-muted-foreground">
        {done}/{total}
      </span>
    </div>
  );
}
