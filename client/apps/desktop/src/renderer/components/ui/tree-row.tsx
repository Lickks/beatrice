import { ChevronDown, ChevronRight, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

export function TreeRow({ label, title = label, icon: Icon, depth = 0, selected, expanded, expandLabel,
  onActivate, onExpand, mono, trailing, actions }: {
  label: string;
  title?: string;
  icon: LucideIcon;
  depth?: number;
  selected?: boolean;
  expanded?: boolean;
  expandLabel?: string;
  onActivate: () => void;
  onExpand?: () => void;
  mono?: boolean;
  trailing?: ReactNode;
  actions?: ReactNode;
}) {
  const Caret = expanded ? ChevronDown : ChevronRight;
  const caret = expanded === undefined ? <span aria-hidden className="w-[13px] shrink-0" />
    : <Caret size={13} className="shrink-0 text-[var(--settings-theme-icon)]" aria-hidden />;
  return (
    <div className={cn('group relative flex min-w-0 items-center rounded-md transition-colors',
      selected ? 'bg-[var(--settings-btn-secondary-bg)]' : 'hover:bg-[var(--surface-hover)]')}
      style={{ paddingInlineStart: 4 + depth * 16 }}>
      {onExpand && <button type="button" className="inline-flex h-7 w-[19px] shrink-0 items-center rounded"
        title={expandLabel} aria-label={expandLabel} aria-expanded={expanded} onClick={onExpand}>
        {caret}
      </button>}
      <button type="button" onClick={onActivate} aria-current={selected || undefined}
        aria-expanded={onExpand ? undefined : expanded} title={title}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 pr-1 text-left text-[var(--msg-assistant-text)]">
        {!onExpand && caret}
        <Icon size={13} className="shrink-0 text-[var(--settings-theme-icon)]" aria-hidden />
        <span className={cn('min-w-0 flex-1 truncate text-13', mono && 'font-mono text-sm')}>{label}</span>
        {trailing && <span className={cn('shrink-0', actions && 'group-focus-within:invisible group-hover:invisible')}>{trailing}</span>}
      </button>
      {actions}
    </div>
  );
}
