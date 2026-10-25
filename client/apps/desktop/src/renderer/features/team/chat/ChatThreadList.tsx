/**
 * 对话列表（照 Multica chat-thread-list + new-chat-button）：置顶 / 最近两组，已归档收在底部入口里单独一屏；
 * 每行两行：标题 + 时间，最后一条消息预览（在跑时换成转圈「回复中…」），未读圆点；
 * 悬停菜单可重命名、置顶、归档 / 取消归档、删除（删除要确认，只在已归档里）。
 * 空间里还没有能对话的数字员工时，新建入口写明并给「去创建数字员工」。
 */
import { Archive, ArchiveRestore, ArrowLeft, Bot, MoreHorizontal, Pencil, Pin, PinOff, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import { ENGINE_LABEL, type TeamEmployee } from '../employees/types';
import { OptionsPicker } from '../issues/pickers';
import { chatApi, formatChatTime, groupChats, toPreview, type TeamChat } from './model';

/** 空间里没有能对话的数字员工：写明原因，给去创建的入口 */
export function NoEmployees({ onCreateEmployee }: { onCreateEmployee: () => void }) {
  const { t } = useTranslation('teamChat');
  return (
    <div className="flex flex-col items-center gap-3 px-3 py-4 text-center" data-chat-no-employees>
      <Bot size={22} className="text-[var(--text-tertiary)]" />
      <p className="text-sm text-[var(--text-secondary)]">{t('list.noEmployees')}</p>
      <Button variant="cta" size="sm" compact onClick={onCreateEmployee}>
        {t('list.createEmployee')}
      </Button>
    </div>
  );
}

export function NewChatButton({
  employees,
  loaded = true,
  onPick,
  onCreateEmployee,
  trigger,
}: {
  employees: TeamEmployee[];
  /** 数字员工列表取回来了（没取回来前不说「还没有」） */
  loaded?: boolean;
  onPick: (employeeId: string) => void;
  onCreateEmployee: () => void;
  trigger?: ReactNode;
}) {
  const { t } = useTranslation('teamChat');
  const usable = employees.filter((e) => !e.archived_at && e.can_invoke);
  const button = trigger ?? (
    <button
      type="button"
      aria-label={t('list.new')}
      title={t('list.new')}
      className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
    >
      <Plus size={15} strokeWidth={1.8} />
    </button>
  );
  if (loaded && !usable.length) {
    return (
      <Popover>
        <PopoverTrigger asChild>{button}</PopoverTrigger>
        <PopoverContent align="start" className="z-[10001] w-64 p-1">
          <NoEmployees onCreateEmployee={onCreateEmployee} />
        </PopoverContent>
      </Popover>
    );
  }
  return (
    <OptionsPicker
      ariaLabel={t('list.new')}
      options={usable.map((e) => ({
        value: e.id,
        label: e.name,
        icon: <EmployeeAvatar avatar={e.avatar} name={e.name} size={18} />,
        trailing: <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{ENGINE_LABEL[e.engine]}</span>,
      }))}
      selected={[]}
      onSelect={onPick}
      width="w-72"
      trigger={button}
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
  employeesLoaded,
  running,
  onSelect,
  onNew,
  onDeleted,
  onCreateEmployee,
}: {
  chats: TeamChat[];
  activeId: string | null;
  employees: TeamEmployee[];
  employeesLoaded: boolean;
  /** 有一轮还没结束的对话 */
  running: ReadonlySet<string>;
  onSelect: (chat: TeamChat) => void;
  onNew: (employeeId: string) => void;
  onDeleted: (chatId: string) => void;
  onCreateEmployee: () => void;
}) {
  const { t, i18n } = useTranslation('teamChat');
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
    const title = chat.title || t('untitled');
    const unread = chat.has_unread && chat.id !== activeId;
    const last = chat.last_message;
    const preview = running.has(chat.id) ? (
      <span className="flex min-w-0 items-center gap-1 text-[var(--diff-add-fg)]" data-chat-typing>
        <Spinner size={11} />
        <span className="truncate">{t('list.typing')}</span>
      </span>
    ) : last?.failure_reason ? (
      <span className="block truncate text-[var(--error-fg)]">{t('list.failed')}</span>
    ) : (
      <span className={cn('block truncate', unread ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]')}>
        {last ? `${last.role === 'user' ? t('list.you') : ''}${toPreview(last.content)}` : t('list.noMessages')}
      </span>
    );
    return (
      <div
        key={chat.id}
        role="button"
        tabIndex={0}
        data-chat-id={chat.id}
        aria-current={chat.id === activeId ? 'true' : undefined}
        className={cn(
          'group relative flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2',
          chat.id === activeId ? 'bg-[var(--surface-chip)]' : 'hover:bg-[var(--surface-hover)]',
        )}
        onClick={() => onSelect(chat)}
        onKeyDown={(e) => e.key === 'Enter' && onSelect(chat)}
      >
        <EmployeeAvatar avatar={chat.employee_avatar} name={chat.employee_name} size={28} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {renaming === chat.id ? (
              <RenameInput
                initial={chat.title}
                onDone={(next) => {
                  setRenaming(null);
                  if (next) void run(() => chatApi.update(chat.id, { title: next }));
                }}
              />
            ) : (
              <span className={cn('min-w-0 flex-1 truncate text-sm', unread ? 'font-semibold' : 'font-medium')} title={title}>
                {title}
              </span>
            )}
            {chat.pinned && !archived && <Pin size={11} className="shrink-0 text-[var(--text-tertiary)]" aria-label={t('list.pinned')} />}
            <span className="shrink-0 text-11 text-[var(--text-tertiary)] group-focus-within:invisible group-hover:invisible">
              {formatChatTime(last?.created_at ?? chat.updated_at, i18n.language)}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-xs">
            <div className="min-w-0 flex-1">{preview}</div>
            {unread && <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-cta-bg)]" aria-label={t('list.unread')} />}
          </div>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('list.menu', { title })}
              className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded opacity-0 hover:bg-[var(--surface-hover)] focus:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100"
              onClick={(e) => e.stopPropagation()}
            >
              <MoreHorizontal size={14} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-w-64" onClick={(e) => e.stopPropagation()}>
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
            {archived ? (
              <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void remove(chat)}>
                <Trash2 size={14} /> {t('menu.delete')}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuLabel className="text-xs font-normal text-[var(--text-tertiary)]">{t('menu.deleteHint')}</DropdownMenuLabel>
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
            <NewChatButton employees={employees} loaded={employeesLoaded} onPick={onNew} onCreateEmployee={onCreateEmployee} />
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
            {chats.length === 0 &&
              (employeesLoaded && !employees.some((e) => !e.archived_at && e.can_invoke) ? (
                <NoEmployees onCreateEmployee={onCreateEmployee} />
              ) : (
                <p className="px-2 py-4 text-xs text-[var(--text-tertiary)]">{t('list.empty')}</p>
              ))}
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
