import { Clock, LoaderCircle, Sparkles } from 'lucide-react';
import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

export interface QuickChatItem {
  id: string;
  title: string;
  running?: boolean;
  unread?: boolean;
}

const triggerClass = 'inline-flex h-6 min-w-0 shrink-0 items-center gap-1.5 rounded-md px-2 hover:bg-sidebar-item-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

export function QuickChatBar({ children, leading }: { children?: ReactNode; leading?: ReactNode }) {
  return (
    <footer data-testid="quick-chat-bar" className="relative z-40 flex h-[29px] shrink-0 items-center justify-between gap-3 border-t border-sidebar-border bg-sidebar px-3 text-xs text-[var(--text-secondary)]">
      <div className="min-w-0">{leading}</div>
      {children}
    </footer>
  );
}

function readRecents(key: string): string[] {
  try {
    const items: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    return Array.isArray(items) ? items.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function useQuickChatRecents(scope: string) {
  const key = 'beatrice.quickChat.recent:' + scope;
  const [snapshot, setSnapshot] = useState(() => ({ key, ids: readRecents(key) }));
  const ids = snapshot.key === key ? snapshot.ids : readRecents(key);
  const remember = useCallback((id: string) => {
    const current = readRecents(key);
    if (current[0] === id) return;
    const next = [id, ...current.filter((item) => item !== id)].slice(0, 12);
    setSnapshot({ key, ids: next });
    try {
      sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      // The latest conversation remains available in this window.
    }
  }, [key]);
  return { ids, remember };
}

export function QuickChatActions({
  conversations, visited, openId, newOpen, onNew, onSelect,
}: {
  conversations: QuickChatItem[];
  visited: readonly string[];
  openId?: string | null;
  newOpen: boolean;
  onNew: () => void;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const byId = new Map(conversations.map((chat) => [chat.id, chat]));
  const eligible = [
    ...conversations.filter((chat) => chat.running || chat.unread).map((chat) => chat.id),
    ...visited,
  ];
  const tabs = [...new Set(eligible)].flatMap((id) => {
    const chat = byId.get(id);
    return chat ? [chat] : [];
  });

  const status = (chat: QuickChatItem) => chat.running ? t('quickChat.running') : chat.unread ? t('quickChat.unread') : undefined;
  const activity = (chat: QuickChatItem) => chat.running
    ? <LoaderCircle aria-hidden size={12} className="shrink-0 animate-spin text-[var(--status-bar-accent)] motion-reduce:animate-none" />
    : chat.unread
      ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--accent-cta-bg-pure)]" />
      : null;

  const menu = (label: string, content: ReactNode, items: QuickChatItem[]) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={label} title={label} className={triggerClass}>{content}</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="max-h-[50vh] w-72 overflow-y-auto">
        {items.length ? items.map((chat) => (
          <DropdownMenuItem key={chat.id} data-quick-chat-id={chat.id} onSelect={() => onSelect(chat.id)} title={status(chat) ? status(chat) + ' · ' + chat.title : chat.title}>
            {activity(chat)}
            <span className="min-w-0 flex-1 truncate">{chat.title}</span>
            {status(chat) && <span className="shrink-0 text-xs text-muted-foreground">{status(chat)}</span>}
          </DropdownMenuItem>
        )) : <DropdownMenuItem disabled>{t('quickChat.empty')}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div className="flex min-w-0 items-center justify-end gap-1">
      {tabs.slice(0, 3).map((chat) => (
        <button key={chat.id} type="button" aria-pressed={chat.id === openId}
          title={status(chat) ? status(chat) + ' · ' + chat.title : chat.title}
          className={cn(triggerClass, 'max-w-36 shrink bg-[var(--surface-chip)] aria-pressed:text-[var(--text-primary)]')}
          onClick={() => onSelect(chat.id)}>
          {activity(chat)}
          <span className="truncate">{chat.title}</span>
        </button>
      ))}
      {tabs.length > 3 && menu(t('quickChat.more', { count: tabs.length - 3 }), '+' + (tabs.length - 3), tabs.slice(3))}
      <button type="button" className={cn(triggerClass, 'whitespace-nowrap aria-pressed:text-[var(--text-primary)]')} aria-pressed={newOpen} onClick={onNew}>
        <Sparkles aria-hidden size={14} />{t('quickChat.ask')}
      </button>
      {menu(t('quickChat.recent'), <Clock aria-hidden size={14} />, conversations.slice(0, 20))}
    </div>
  );
}
