import type { LucideIcon } from 'lucide-react';
import { useId } from 'react';

import { cn } from '@/lib/utils';

export function AccessRadioGroup<T extends string>({
  label,
  options,
  value,
  disabled,
  onChange,
}: {
  label: string;
  options: { value: T; label: string; icon: LucideIcon }[];
  value: T;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  const name = useId();

  return (
    <div role="radiogroup" aria-label={label} className="flex flex-col divide-y divide-[var(--settings-theme-card-border)]">
      {options.map(({ value: choice, label: text, icon: Icon }) => (
        <label
          key={choice}
          className={cn(
            'relative flex items-center gap-3 px-4 py-3 text-left',
            disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-[var(--surface-hover)]',
          )}
        >
          <input className="peer sr-only" type="radio" name={name} value={choice} checked={value === choice}
            disabled={disabled} onChange={() => onChange(choice)} />
          <span
            className="flex size-4 shrink-0 items-center justify-center rounded-full border-[1.5px] border-[var(--text-secondary)] peer-checked:border-[var(--text-primary)] peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2"
            aria-hidden
          >
            {value === choice && <span className="size-2 rounded-full bg-[var(--text-primary)]" />}
          </span>
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]" aria-hidden>
            <Icon size={15} strokeWidth={1.8} />
          </span>
          <span className="min-w-0 text-14 font-medium text-[var(--text-primary)]">{text}</span>
        </label>
      ))}
    </div>
  );
}
