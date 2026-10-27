/** 表情回应（照 Multica ReactionBar）：评论和任务本身共用一套，同一表情按人合并计数，悬停看是谁 */
import { useState, type ReactNode } from 'react';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { useIssueCatalog } from '../catalog';
import type { TeamReaction } from '../types';

export const QUICK_EMOJI = ['👍', '❤️', '🎉', '😄', '👀', '🚀'];

export function Reactions({
  reactions,
  meId,
  onToggle,
  className = 'mt-1',
}: {
  reactions: TeamReaction[];
  meId?: string;
  onToggle: (emoji: string, mine: boolean) => void;
  className?: string;
}) {
  const catalog = useIssueCatalog();
  const groups = new Map<string, TeamReaction[]>();
  for (const r of reactions) groups.set(r.emoji, [...(groups.get(r.emoji) ?? []), r]);
  if (!groups.size) return null;
  return (
    <div className={cn('flex flex-wrap gap-1', className)}>
      {[...groups].map(([emoji, list]) => {
        const mine = list.some((r) => r.actor_type === 'member' && r.actor_id === meId);
        return (
          <button
            key={emoji}
            type="button"
            aria-pressed={mine}
            title={list.map((r) => catalog.actorName(r.actor_type, r.actor_id)).join(', ')}
            className={cn(
              'flex h-6 items-center gap-1 rounded-full border px-2 text-xs',
              mine ? 'border-[var(--accent-cta-bg)] bg-[var(--surface-chip)]' : 'border-[var(--border-default)]',
            )}
            onClick={() => onToggle(emoji, mine)}
          >
            <span>{emoji}</span>
            <span>{list.length}</span>
          </button>
        );
      })}
    </div>
  );
}

export function EmojiPicker({ onPick, trigger }: { onPick: (emoji: string) => void; trigger: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="z-[10001] flex w-auto gap-1 p-1">
        {QUICK_EMOJI.map((e) => (
          <button
            key={e}
            type="button"
            className="h-7 w-7 rounded-md text-base hover:bg-[var(--surface-hover)]"
            onClick={() => {
              onPick(e);
              setOpen(false);
            }}
          >
            {e}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
