import { Clock, LoaderCircle, Sparkles, X } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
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

export function useQuickChatRecents(scope: string, limit = 12) {
  const key = 'beatrice.quickChat.recent:' + scope;
  const [snapshot, setSnapshot] = useState(() => ({ key, ids: readRecents(key) }));
  const ids = snapshot.key === key ? snapshot.ids : readRecents(key);
  const updateRecents = useCallback((update: (items: string[]) => string[]) => {
    setSnapshot((current) => {
      const previous = current.key === key ? current.ids : readRecents(key);
      const next = update(previous);
      if (next === previous) return current;
      return { key, ids: next };
    });
  }, [key]);
  useEffect(() => {
    if (snapshot.key !== key) return;
    try {
      sessionStorage.setItem(key, JSON.stringify(snapshot.ids));
    } catch {
      // Keep recent tabs available in this window.
    }
  }, [key, snapshot]);
  const remember = useCallback((id: string) => updateRecents((items) =>
    items[0] === id ? items : [id, ...items.filter((item) => item !== id)].slice(0, limit),
  ), [limit, updateRecents]);
  const forget = useCallback((id: string) => updateRecents((items) => items.filter((item) => item !== id)), [updateRecents]);
  return { ids, remember, forget };
}

function useQuickChatLabels() {
  const { t } = useTranslation();
  const status = (chat: QuickChatItem) => chat.running ? t('quickChat.running') : chat.unread ? t('quickChat.unread') : undefined;
  return { t, status };
}

function ChatActivity({ chat }: { chat: QuickChatItem }) {
  if (chat.running) {
    return <LoaderCircle aria-hidden size={12} className="shrink-0 animate-spin text-[var(--status-bar-accent)] motion-reduce:animate-none" />;
  }
  return chat.unread ? <span aria-hidden data-quick-chat-unread className="size-1.5 shrink-0 rounded-full bg-[var(--accent-cta-bg-pure)]" /> : null;
}

export function QuickChatHistory({ label, children, conversations, onSelect, className, side = 'top' }: {
  label: string;
  children: ReactNode;
  conversations: QuickChatItem[];
  onSelect: (id: string) => void;
  className?: string;
  side?: 'top' | 'bottom';
}) {
  const { t, status } = useQuickChatLabels();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={label} title={label} className={cn(triggerClass, className)}>{children}</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side={side} align={side === 'top' ? 'end' : 'start'} className="max-h-[50vh] w-72 overflow-y-auto">
        {conversations.length ? conversations.map((chat) => (
          <DropdownMenuItem key={chat.id} data-quick-chat-id={chat.id} onSelect={() => onSelect(chat.id)} title={chat.title}>
            <ChatActivity chat={chat} />
            <span className="min-w-0 flex-1 truncate">{chat.title}</span>
            {status(chat) && <span className="shrink-0 text-xs text-muted-foreground">{status(chat)}</span>}
          </DropdownMenuItem>
        )) : <DropdownMenuItem disabled>{t('quickChat.empty')}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function QuickChatActions({
  conversations, visited, openId, newOpen, onNew, onSelect, onForget,
}: {
  conversations: QuickChatItem[];
  visited: readonly string[];
  openId?: string | null;
  newOpen: boolean;
  onForget: (id: string) => void;
  onNew: () => void;
  onSelect: (id: string) => void;
}) {
  const { t, status } = useQuickChatLabels();
  const byId = new Map(conversations.map((chat) => [chat.id, chat]));
  const eligible = [
    ...conversations.filter((chat) => chat.running || chat.unread).map((chat) => chat.id),
    ...visited,
  ];
  const tabs = [...new Set(eligible)].flatMap((id) => {
    const chat = byId.get(id);
    return chat ? [chat] : [];
  });

  return (
    <div className="flex min-w-0 items-center justify-end gap-1">
      {tabs.slice(0, 3).map((chat) => (
        <div key={chat.id} className="group flex min-w-0 max-w-40 items-center rounded-md bg-[var(--surface-chip)]">
          <button type="button" aria-pressed={chat.id === openId}
            title={status(chat) ? status(chat) + ' · ' + chat.title : chat.title}
            className={cn(triggerClass, 'shrink aria-pressed:text-[var(--text-primary)]')}
            onClick={() => onSelect(chat.id)}>
            <ChatActivity chat={chat} />
            <span className="truncate">{chat.title}</span>
          </button>
          {visited.includes(chat.id) && !chat.running && !chat.unread && (
            <button type="button" title={t('quickChat.closeTab', { title: chat.title })}
              aria-label={t('quickChat.closeTab', { title: chat.title })}
              className="flex size-5 shrink-0 items-center justify-center rounded-md opacity-0 hover:bg-sidebar-item-hover focus-visible:opacity-100 group-hover:opacity-100"
              onClick={() => onForget(chat.id)}>
              <X size={12} aria-hidden />
            </button>
          )}
        </div>
      ))}
      {tabs.length > 3 && (
        <QuickChatHistory label={t('quickChat.more', { count: tabs.length - 3 })} conversations={tabs.slice(3)} onSelect={onSelect}>
          {'+' + (tabs.length - 3)}
        </QuickChatHistory>
      )}
      <button type="button" className={cn(triggerClass, 'whitespace-nowrap aria-pressed:text-[var(--text-primary)]')} aria-pressed={newOpen} onClick={onNew}>
        <Sparkles aria-hidden size={14} />{t('quickChat.ask')}
      </button>
      <QuickChatHistory label={t('quickChat.recent')} conversations={conversations.slice(0, 20)} onSelect={onSelect}>
        <Clock aria-hidden size={14} />
      </QuickChatHistory>
    </div>
  );
}
