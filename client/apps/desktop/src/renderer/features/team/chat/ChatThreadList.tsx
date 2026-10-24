/**
 * 对话列表（照 Multica chat-thread-list + new-chat-button）：置顶 / 最近两组，已归档收在底部入口里单独一屏；
 * 行上有未读点，悬停菜单可重命名、置顶、归档 / 取消归档、删除（删除要确认，只在已归档里）。
 */
import { Archive, ArchiveRestore, ArrowLeft, MoreHorizontal, Pencil, Pin, PinOff, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import type { TeamEmployee } from '../employees/types';
import { OptionsPicker } from '../issues/pickers';
import { chatApi, groupChats, type TeamChat } from './model';

export function NewChatButton({ employees, onPick }: { employees: TeamEmployee[]; onPick: (employeeId: string) => void }) {
  const { t } = useTranslation('teamChat');
  const usable = employees.filter((e) => !e.archived_at && e.can_invoke);
  return (
    <OptionsPicker
      ariaLabel={t('list.new')}
      options={usable.map((e) => ({ value: e.id, label: e.name, icon: <EmployeeAvatar avatar={e.avatar} name={e.name} size={18} /> }))}
      selected={[]}
      onSelect={onPick}
      trigger={
        <button
          type="button"
          aria-label={t('list.new')}
          title={t('list.new')}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
        >
          <Plus size={15} strokeWidth={1.8} />
        </button>
      }
    />
  );
}

function RenameInput({ initial, onDone }: { initial: string; onDone: (title: string | null) => void }) {
  const { t } = useTranslation('teamChat');
  const [value, setValue] = useState(initial);
  return (
    <input
      autoFocus
      aria-label={t('menu.rename')}
      className="min-w-0 flex-1 rounded border border-[var(--border-default)] bg-transparent px-1 text-sm outline-none"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => onDone(value.trim() && value.trim() !== initial ? value.trim() : null)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') onDone(null);
      }}
    />
  );
}

export function ChatThreadList({
  chats,
  activeId,
  employees,
  onSelect,
  onNew,
  onDeleted,
}: {
  chats: TeamChat[];
  activeId: string | null;
  employees: TeamEmployee[];
  onSelect: (chat: TeamChat) => void;
  onNew: (employeeId: string) => void;
  onDeleted: (chatId: string) => void;
}) {
  const { t } = useTranslation('teamChat');
  const { confirm } = useConfirmDialog();
  const [view, setView] = useState<'history' | 'archived'>('history');
  const [renaming, setRenaming] = useState<string | null>(null);
  const groups = groupChats(chats);

  useEffect(() => {
    if (view === 'archived' && groups.archived.length === 0) setView('history');
  }, [view, groups.archived.length]);

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };

  const remove = async (chat: TeamChat) => {
    const ok = await confirm({
      title: t('delete.title'),
      description: t('delete.description', { title: chat.title || t('untitled') }),
      confirmText: t('delete.confirm'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    await run(async () => {
      await chatApi.remove(chat.id);
      onDeleted(chat.id);
    });
  };

  const row = (chat: TeamChat) => {
    const archived = chat.status === 'archived';
    return (
      <div
        key={chat.id}
        role="button"
        tabIndex={0}
        data-chat-id={chat.id}
        aria-current={chat.id === activeId ? 'true' : undefined}
        className={cn(
          'group flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-sm',
          chat.id === activeId ? 'bg-[var(--surface-chip)]' : 'hover:bg-[var(--surface-hover)]',
        )}
        onClick={() => onSelect(chat)}
        onKeyDown={(e) => e.key === 'Enter' && onSelect(chat)}
      >
        <EmployeeAvatar avatar={chat.employee_avatar} name={chat.employee_name} size={18} />
        {renaming === chat.id ? (
          <RenameInput
            initial={chat.title}
            onDone={(title) => {
              setRenaming(null);
              if (title) void run(() => chatApi.update(chat.id, { title }));
            }}
          />
        ) : (
          <span className={cn('min-w-0 flex-1 truncate', chat.has_unread && 'font-medium')}>{chat.title || t('untitled')}</span>
        )}
        {chat.pinned && !archived && <Pin size={12} className="shrink-0 text-[var(--text-tertiary)]" aria-label={t('list.pinned')} />}
        {chat.has_unread && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-cta-bg)]" aria-label={t('list.unread')} />}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('list.menu', { title: chat.title || t('untitled') })}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded opacity-0 hover:bg-[var(--surface-hover)] focus:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100"
              onClick={(e) => e.stopPropagation()}
            >
              <MoreHorizontal size={14} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            <DropdownMenuItem onSelect={() => setRenaming(chat.id)}>
              <Pencil size={14} /> {t('menu.rename')}
            </DropdownMenuItem>
            {!archived && (
              <DropdownMenuItem onSelect={() => void run(() => chatApi.pin(chat.id, !chat.pinned))}>
                {chat.pinned ? <PinOff size={14} /> : <Pin size={14} />} {chat.pinned ? t('menu.unpin') : t('menu.pin')}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => void run(() => chatApi.archive(chat.id, !archived))}>
              {archived ? <ArchiveRestore size={14} /> : <Archive size={14} />} {archived ? t('menu.unarchive') : t('menu.archive')}
            </DropdownMenuItem>
            {archived && (
              <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void remove(chat)}>
                <Trash2 size={14} /> {t('menu.delete')}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  };

  const header = (label: string) => <div className="px-2 pb-1 pt-3 text-xs text-[var(--text-tertiary)]">{label}</div>;

  return (
    <div className="flex h-full min-h-0 flex-col" aria-label={t('list.title')}>
      <div className="flex h-10 shrink-0 items-center gap-1 px-3">
        {view === 'archived' ? (
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1 text-sm font-medium"
            onClick={() => setView('history')}
          >
            <ArrowLeft size={14} /> {t('list.archived')} <span className="text-[var(--text-tertiary)]">{groups.archived.length}</span>
          </button>
        ) : (
          <>
            <span className="min-w-0 flex-1 truncate text-sm font-medium">{t('list.title')}</span>
            <NewChatButton employees={employees} onPick={onNew} />
          </>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
        {view === 'archived' ? (
          groups.archived.map(row)
        ) : (
          <>
            {groups.pinned.length > 0 && header(t('list.pinnedGroup'))}
            {groups.pinned.map(row)}
            {groups.recent.length > 0 && header(t('list.recent'))}
            {groups.recent.map(row)}
            {chats.length === 0 && <p className="px-2 py-4 text-xs text-[var(--text-tertiary)]">{t('list.empty')}</p>}
          </>
        )}
      </div>
      {view === 'history' && groups.archived.length > 0 && (
        <button
          type="button"
          className="flex h-9 shrink-0 items-center gap-2 border-t border-[var(--border-default)] px-4 text-xs hover:bg-[var(--surface-hover)]"
          onClick={() => setView('archived')}
        >
          <Archive size={14} />
          <span className="min-w-0 flex-1 truncate text-left font-medium">{t('list.archived')}</span>
          <span className="text-[var(--text-tertiary)]">{groups.archived.length}</span>
        </button>
      )}
    </div>
  );
}
