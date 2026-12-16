import { ChevronDown, ChevronRight, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

export function TreeRow({ label, title = label, icon: Icon, depth = 0, selected, expanded, expandLabel,
  onActivate, onExpand, reserveExpandSpace = true, mono, trailing, actions }: {
  label: string;
  title?: string;
  icon: LucideIcon;
  depth?: number;
  selected?: boolean;
  expanded?: boolean;
  expandLabel?: string;
  onActivate: () => void;
  onExpand?: () => void;
  reserveExpandSpace?: boolean;
  mono?: boolean;
  trailing?: ReactNode;
  actions?: ReactNode;
}) {
  const Caret = expanded ? ChevronDown : ChevronRight;
  const caret = expanded === undefined ? <span aria-hidden className="w-[13px] shrink-0" />
    : <Caret size={13} className="shrink-0 text-[var(--settings-theme-icon)]" aria-hidden />;
  return (
    <div className={cn('group relative flex h-7 min-w-0 items-center rounded-md transition-colors',
      selected ? 'bg-[var(--settings-btn-secondary-bg)]' : 'hover:bg-[var(--surface-hover)]')}
      style={{ paddingInlineStart: 4 + depth * 16 }}>
      {onExpand && <button type="button" className="inline-flex h-7 w-[19px] shrink-0 items-center rounded"
        title={expandLabel} aria-label={expandLabel} aria-expanded={expanded} onClick={onExpand}>
        {caret}
      </button>}
      <button type="button" onClick={onActivate} aria-current={selected || undefined}
        aria-expanded={onExpand ? undefined : expanded} title={title}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md pr-1 text-left leading-5 text-[var(--msg-assistant-text)]">
        {!onExpand && (expanded !== undefined || reserveExpandSpace) && caret}
        <Icon size={13} className="shrink-0 text-[var(--settings-theme-icon)]" aria-hidden />
        <span className={cn('min-w-0 flex-1 truncate', mono ? 'font-mono text-sm' : 'text-13', 'leading-5')}>{label}</span>
        {trailing && <span className={cn('shrink-0', actions && 'group-hover:invisible')}>{trailing}</span>}
      </button>
      {actions}
    </div>
  );
}
