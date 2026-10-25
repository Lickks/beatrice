/**
 * Team 用量 / 设置里的下拉：照 Solo 设置「显示语言」那套 Radix Select 写法（胶囊触发器、圆角浮层、勾选标记），
 * 不用原生 <select>。选项文字过长时在触发器和浮层里都截断，悬停看全称。
 */
import * as Select from '@radix-ui/react-select';
import { Check, ChevronDown } from 'lucide-react';

import { cn } from '@/lib/utils';

export function TeamSelect<V extends string>({
  id,
  value,
  onValueChange,
  options,
  ariaLabel,
  disabled,
  className,
  size = 'md',
}: {
  id?: string;
  value: V;
  onValueChange: (value: V) => void;
  options: { value: V; label: string }[];
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
  /** sm 跟 28px 高的分段控件并排用 */
  size?: 'sm' | 'md';
}) {
  return (
    <Select.Root value={value} onValueChange={(v) => onValueChange(v as V)} disabled={disabled}>
      <Select.Trigger
        id={id}
        aria-label={ariaLabel}
        className={cn(
          'flex max-w-full shrink-0 items-center justify-between gap-2 rounded-full border px-3 text-13 outline-none transition-colors',
          size === 'sm' ? 'h-7' : 'h-9',
          'border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] text-[var(--settings-input-text)]',
          'enabled:hover:bg-[var(--settings-menu-bg-hover)] focus:ring-2 focus:ring-[var(--focus-ring-soft)] disabled:opacity-60',
          className,
        )}
      >
        <span className="min-w-0 truncate text-left">
          <Select.Value />
        </span>
        <Select.Icon asChild>
          <ChevronDown size={14} className="shrink-0 text-[var(--settings-eye-icon)]" aria-hidden="true" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          position="popper"
          side="bottom"
          align="end"
          sideOffset={6}
          className={cn(
            'z-[10010] max-h-[18rem] w-[var(--radix-select-trigger-width)] min-w-[200px] max-w-[320px] overflow-y-auto rounded-xl p-2',
            'border border-[var(--settings-input-border)] bg-[var(--settings-theme-card-bg)] shadow-[var(--shadow-menu)]',
          )}
        >
          <Select.Viewport className="flex flex-col gap-[2px]">
            {options.map((o) => (
              <Select.Item
                key={o.value}
                value={o.value}
                title={o.label}
                className={cn(
                  'flex h-9 w-full cursor-pointer select-none items-center justify-between gap-3 rounded-[8px] px-3 text-left text-13 outline-none transition-colors',
                  'text-[var(--settings-input-text)] data-[highlighted]:bg-[var(--settings-menu-bg-hover)]',
                  'data-[state=checked]:bg-[var(--settings-menu-bg-selected)] data-[state=checked]:text-[var(--settings-menu-text-selected)]',
                )}
              >
                <Select.ItemText className="min-w-0 truncate">{o.label}</Select.ItemText>
                <Select.ItemIndicator>
                  <Check size={16} className="shrink-0 text-[var(--settings-theme-icon-active)]" />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}
