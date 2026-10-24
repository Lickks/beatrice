/**
 * 对话窗（照 Multica chat-window）：头部（数字员工、项目上下文、菜单）→ 横幅 → 消息列表（Markdown、运行状态条、
 * 「查看详情」打开执行记录）→ 排在后面的消息 → 输入框（附件、发送、停止）。还没发过消息时显示开场建议，
 * 点了只填进输入框。停止一轮还没产出内容的运行，那条消息回到输入框（Multica draft restore）。
 */
import { Archive, ArchiveRestore, Bot, FolderKanban, MoreHorizontal, Pencil, Send, Square, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { useTeamEvents } from '../events';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import type { TeamEmployee } from '../employees/types';
import { AttachmentCards, AttachmentDraft, type UploadedBlob } from '../issues/attachments';
import { RunTranscriptDialog } from '../issues/detail/ExecutionLog';
import { TeamMarkdown } from '../issues/mentions';
import { OptionsPicker } from '../issues/pickers';
import type { TeamRun, TeamRunMessage } from '../issues/types';
import { chatApi, FALLBACK_STARTERS, pickStage, type ChatMessage, type ChatPending, type TeamChat } from './model';

export interface ChatProject {
  id: string;
  title: string;
}

function Banner({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div role="status" className="mx-4 mb-2 flex items-center gap-2 rounded-md bg-[var(--surface-chip)] px-3 py-2 text-xs">
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}

function MessageBubble({ m, onDetails }: { m: ChatMessage; onDetails: (runId: string) => void }) {
  const { t } = useTranslation('teamChat');
  const { t: tRuns } = useTranslation('teamRuns');
  if (m.role === 'user') {
    return (
      <div className="flex justify-end" data-message-id={m.id} data-role="user">
        <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-lg bg-[var(--surface-chip)] px-3 py-2 text-sm">
          {m.content}
          <AttachmentCards attachments={m.attachments} />
        </div>
      </div>
    );
  }
  const failed = Boolean(m.failure_reason);
  return (
    <div className="flex gap-2" data-message-id={m.id} data-role="assistant">
      <div className="min-w-0 flex-1">
        {failed ? (
          <div className="rounded-md bg-[var(--error-bg)] px-3 py-2 text-sm text-[var(--error-fg)]">
            <div className="font-medium">
              {t('failure.generic')} · {tRuns(`failure.${m.failure_reason}`, { defaultValue: m.failure_reason })}
            </div>
            {m.content && <p className="mt-1 whitespace-pre-wrap text-xs">{m.content}</p>}
          </div>
        ) : m.content === 'Stopped.' ? (
          <p className="text-xs text-[var(--text-tertiary)]">{t('message.stopped')}</p>
        ) : (
          <TeamMarkdown content={m.content} />
        )}
        <AttachmentCards attachments={m.attachments} />
        {m.run_id && (
          <div className="mt-1 flex gap-2 text-xs text-[var(--text-tertiary)]">
            {m.elapsed_ms != null && <span>{t('message.elapsed', { seconds: Math.max(1, Math.round(m.elapsed_ms / 1000)) })}</span>}
            <button type="button" className="hover:text-[var(--text-secondary)]" onClick={() => onDetails(m.run_id!)}>
              {t('status.details')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function StatusBar({
  pending,
  runMessages,
  onDetails,
}: {
  pending: ChatPending;
  runMessages: TeamRunMessage[];
  onDetails: () => void;
}) {
  const { t } = useTranslation('teamChat');
  const { stage, tool, toolName } = pickStage(pending.status, runMessages);
  return (
    <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]" role="status" aria-label={t('status.label')}>
      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent-cta-bg)]" />
      <span data-stage={stage}>
        {t(`stage.${stage}`)}
        {tool ? ` · ${t(`tool.${tool}`, { name: toolName })}` : ''}
        {stage === 'waiting' && pending.wait_reason ? ` · ${pending.wait_reason}` : ''}
      </span>
      <button type="button" className="text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]" onClick={onDetails}>
        {t('status.details')}
      </button>
    </div>
  );
}

export function ChatWindow({
  spaceId,
  chat,
  employee,
  projects,
  onCreate,
  onSent,
  onDeleted,
  onOpenEmployee,
}: {
  spaceId: string;
  chat: TeamChat | null;
  employee: TeamEmployee | undefined;
  projects: ChatProject[];
  /** 还没有对话时（新建）第一条消息发送前建对话 */
  onCreate: (projectId: string | null) => Promise<TeamChat>;
  onSent: (chat: TeamChat) => void;
  onDeleted: (chatId: string) => void;
  onOpenEmployee: (employeeId: string) => void;
}) {
  const { t } = useTranslation('teamChat');
  const { confirm } = useConfirmDialog();
  const chatId = chat?.id ?? null;
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [pending, setPending] = useState<ChatPending | null>(null);
  const [runMessages, setRunMessages] = useState<TeamRunMessage[]>([]);
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<UploadedBlob[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftProject, setDraftProject] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const [renaming, setRenaming] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const headRun = pending?.run_id ?? null;

  const loadMessages = useCallback(async () => {
    if (!chatId) return [];
    const page = await chatApi.messages(chatId);
    setMessages(page.messages);
    setCursor(page.has_more ? page.next_cursor : null);
    return page.messages;
  }, [chatId]);

  const loadPending = useCallback(() => {
    if (!chatId) return;
    chatApi.pending(chatId).then(setPending).catch(() => {});
  }, [chatId]);

  const reload = useCallback(() => {
    void loadMessages().catch((e) => setError(decodeTeamError(e).message));
    loadPending();
  }, [loadMessages, loadPending]);

  useEffect(reload, [reload]);

  useEffect(() => {
    if (chatId && chat?.has_unread) void chatApi.read(chatId).catch(() => {});
  }, [chatId, chat?.has_unread]);

  useEffect(() => {
    setRunMessages([]);
    if (headRun) chatApi.runMessages(headRun).then((list) => setRunMessages(Array.isArray(list) ? list : [])).catch(() => {});
  }, [headRun]);

  useEffect(() => {
    bottom.current?.scrollIntoView?.({ block: 'end' });
  }, [messages.length, pending?.run_id]);

  useTeamEvents((e) => {
    if (!chatId) return;
    const p = (e.payload ?? {}) as Record<string, unknown>;
    if (e.type === 'reset') reload();
    else if (e.type.startsWith('chat:') && p.chat_id === chatId) {
      if (e.type === 'chat:message' || e.type === 'chat:done') reload();
    } else if (e.type === 'run:message' && p.run_id === headRun) {
      const m = p as unknown as TeamRunMessage;
      setRunMessages((list) => (list.some((x) => x.seq === m.seq) ? list : [...list, m]));
    } else if (e.type.startsWith('run:') && p.chat_id === chatId) loadPending();
  });

  const loadOlder = async () => {
    if (!chatId || !cursor) return;
    const page = await chatApi.messages(chatId, cursor);
    setMessages((list) => [...page.messages, ...list]);
    setCursor(page.has_more ? page.next_cursor : null);
  };

  const blocked = chat
    ? chat.status === 'archived'
      ? 'archived'
      : chat.employee_archived
        ? 'employeeArchived'
        : !chat.can_invoke
          ? 'noAccess'
          : null
    : !employee
      ? 'noEmployee'
      : employee.archived_at
        ? 'employeeArchived'
        : employee.can_invoke === false
          ? 'noAccess'
          : null;

  const send = async () => {
    const content = input.trim();
    if (!content || sending || blocked) return;
    setSending(true);
    try {
      const target = chat ?? (await onCreate(draftProject));
      await chatApi.send(target.id, content, attachments.map((a) => a.id));
      setInput('');
      setAttachments([]);
      setError(null);
      if (chat) reload();
      onSent(target);
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setSending(false);
    }
  };

  const restore = (contents: string[]) => {
    const text = contents.filter(Boolean).join('\n\n');
    if (text) setInput((prev) => (prev.trim() ? `${text}\n\n${prev}` : text));
  };

  const stop = async () => {
    if (!headRun) return;
    const mine = messages.filter((m) => m.role === 'user' && m.run_id === headRun);
    try {
      await chatApi.stop(headRun);
      const after = await loadMessages();
      loadPending();
      restore(mine.filter((m) => !after.some((x) => x.id === m.id)).map((m) => m.content));
    } catch (e) {
      setError(decodeTeamError(e).message);
    }
  };

  const unqueue = async (runId: string | undefined, edit: boolean) => {
    if (!chatId) return;
    try {
      const { cancelled } = await chatApi.cancelQueued(chatId, runId);
      if (edit) restore(cancelled.map((c) => c.content));
      reload();
    } catch (e) {
      setError(decodeTeamError(e).message);
    }
  };

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };

  const remove = async () => {
    if (!chat) return;
    const ok = await confirm({
      title: t('delete.title'),
      description: t('delete.description', { title: chat.title || t('untitled') }),
      confirmText: t('delete.confirm'),
      confirmVariant: 'destructive',
    });
    if (ok) await act(async () => {
      await chatApi.remove(chat.id);
      onDeleted(chat.id);
    });
  };

  const projectId = chat ? chat.project_id : draftProject;
  const project = projects.find((p) => p.id === projectId);
  const setProject = (value: string) => {
    const next = value === 'none' ? null : value;
    if (!chat) setDraftProject(next);
    else void act(() => chatApi.update(chat.id, { project_id: next }));
  };
  const name = chat?.employee_name ?? employee?.name ?? '';
  const avatar = chat?.employee_avatar ?? employee?.avatar ?? '';
  const empId = chat?.employee_id ?? employee?.id;
  const starters = (employee?.starters ?? []).filter((s) => s.prompt.trim()).slice(0, 3);
  const shownStarters = starters.length
    ? starters
    : FALLBACK_STARTERS.map((k) => ({ label: t(`starters.${k}.label`), prompt: t(`starters.${k}.prompt`) }));
  const empty = messages.length === 0 && !headRun;
  const openDetails = (runId: string) =>
    setTranscript({ id: runId, employee_name: name, status: 'running', created_at: '' } as unknown as TeamRun);

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      <header
        className={cn(
          'flex h-12 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-4',
          window.electronAPI?.platform !== 'darwin' && 'pr-36',
        )}
        style={WINDOW_DRAG_STYLE}
      >
        {empId ? <EmployeeAvatar avatar={avatar} name={name} size={24} /> : <Bot size={18} />}
        <div className="min-w-0 flex-1">
          {renaming && chat ? (
            <input
              autoFocus
              aria-label={t('menu.rename')}
              style={WINDOW_NO_DRAG_STYLE}
              defaultValue={chat.title}
              className="w-full rounded border border-[var(--border-default)] bg-transparent px-1 text-sm outline-none"
              onBlur={(e) => {
                setRenaming(false);
                const title = e.currentTarget.value.trim();
                if (title && title !== chat.title) void act(() => chatApi.update(chat.id, { title }));
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
                if (e.key === 'Escape') setRenaming(false);
              }}
            />
          ) : (
            <div className="truncate text-sm font-medium">{chat ? chat.title || t('untitled') : t('window.newChat')}</div>
          )}
          <div className="truncate text-xs text-[var(--text-tertiary)]">{name}</div>
        </div>
        <div className="flex shrink-0 items-center gap-1" style={WINDOW_NO_DRAG_STYLE}>
        <OptionsPicker
          ariaLabel={t('project.label')}
          align="end"
          options={[{ value: 'none', label: t('project.none') }, ...projects.map((p) => ({ value: p.id, label: p.title }))]}
          selected={[projectId ?? 'none']}
          onSelect={setProject}
          trigger={
            <button
              type="button"
              aria-label={t('project.label')}
              disabled={chat?.status === 'archived'}
              className="flex h-7 max-w-[180px] items-center gap-1 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-50"
            >
              <FolderKanban size={14} />
              <span className="truncate">{project?.title ?? t('project.none')}</span>
            </button>
          }
        />
        {chat && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t('window.menu')}
                className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-[var(--surface-hover)]"
              >
                <MoreHorizontal size={15} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setRenaming(true)}>
                <Pencil size={14} /> {t('menu.rename')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onOpenEmployee(chat.employee_id)}>
                <Bot size={14} /> {t('menu.viewEmployee')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void act(() => chatApi.archive(chat.id, chat.status !== 'archived'))}>
                {chat.status === 'archived' ? <ArchiveRestore size={14} /> : <Archive size={14} />}{' '}
                {chat.status === 'archived' ? t('menu.unarchive') : t('menu.archive')}
              </DropdownMenuItem>
              {chat.status === 'archived' && (
                <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void remove()}>
                  <Trash2 size={14} /> {t('menu.delete')}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-auto px-4 py-4" aria-label={t('window.messages')}>
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {cursor && (
            <button type="button" className="self-center text-xs text-[var(--text-tertiary)] hover:underline" onClick={() => void loadOlder()}>
              {t('window.loadOlder')}
            </button>
          )}
          {empty && empId && (
            <div className="flex flex-col items-center gap-3 py-10 text-center" aria-label={t('starters.title')}>
              <EmployeeAvatar avatar={avatar} name={name} size={40} />
              <p className="text-sm text-[var(--text-secondary)]">{t('window.emptyTitle', { name })}</p>
              {!blocked && (
                <div className="w-full max-w-md space-y-2">
                  {shownStarters.map((s, i) => (
                    <button
                      key={i}
                      type="button"
                      className="w-full rounded-lg border border-[var(--border-default)] px-3 py-2.5 text-left text-sm hover:bg-[var(--surface-hover)]"
                      onClick={() => setInput(s.prompt)}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {messages.map((m) => (
            <MessageBubble key={m.id} m={m} onDetails={openDetails} />
          ))}
          {pending?.run_id && (
            <StatusBar pending={pending} runMessages={runMessages} onDetails={() => openDetails(pending.run_id!)} />
          )}
          <div ref={bottom} />
        </div>
      </div>

      {blocked && (
        <Banner
          action={
            blocked === 'archived' && chat ? (
              <button type="button" className="font-medium hover:underline" onClick={() => void act(() => chatApi.archive(chat.id, false))}>
                {t('menu.unarchive')}
              </button>
            ) : undefined
          }
        >
          {t(`banner.${blocked}`, { name })}
        </Banner>
      )}

      {pending && pending.queued.length > 0 && (
        <div className="mx-4 mb-2 rounded-md border border-[var(--border-default)]" aria-label={t('queue.title')}>
          <div className="flex items-center px-3 py-1.5 text-xs text-[var(--text-tertiary)]">
            <span className="flex-1">{t('queue.title')}</span>
            <button type="button" className="hover:text-[var(--text-secondary)]" onClick={() => void unqueue(undefined, false)}>
              {t('queue.clear')}
            </button>
          </div>
          {pending.queued.map((q) => (
            <div key={q.run_id} className="flex items-center gap-2 border-t border-[var(--border-default)] px-3 py-1.5 text-sm" data-queued-run={q.run_id}>
              <span className="min-w-0 flex-1 truncate">{q.content}</span>
              <button type="button" aria-label={t('queue.edit')} title={t('queue.edit')} onClick={() => void unqueue(q.run_id, true)}>
                <Pencil size={13} />
              </button>
              <button type="button" aria-label={t('queue.remove')} title={t('queue.remove')} onClick={() => void unqueue(q.run_id, false)}>
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="shrink-0 px-4 pb-4">
        <div className="mx-auto max-w-3xl rounded-lg border border-[var(--border-default)] p-2">
          <textarea
            aria-label={t('input.label')}
            className="block max-h-48 min-h-[44px] w-full resize-none bg-transparent px-1 text-sm outline-none placeholder:text-[var(--text-placeholder)]"
            placeholder={blocked ? t('input.disabled') : t('input.placeholder', { name })}
            disabled={Boolean(blocked)}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onCompositionStart={() => (composing.current = true)}
            onCompositionEnd={() => (composing.current = false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !composing.current) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="flex items-center gap-1">
            {!blocked && <AttachmentDraft spaceId={spaceId} value={attachments} onChange={setAttachments} />}
            <span className="flex-1" />
            {error && <span className="truncate text-xs text-[var(--error-fg)]">{error}</span>}
            {headRun && (
              <button
                type="button"
                aria-label={t('input.stop')}
                title={t('input.stop')}
                className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-[var(--surface-hover)]"
                onClick={() => void stop()}
              >
                <Square size={13} />
              </button>
            )}
            <button
              type="button"
              aria-label={t('input.send')}
              title={t('input.send')}
              disabled={!input.trim() || sending || Boolean(blocked)}
              className={cn(
                'flex h-7 w-7 items-center justify-center rounded-md',
                input.trim() && !blocked ? 'bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)]' : 'text-[var(--text-tertiary)]',
              )}
              onClick={() => void send()}
            >
              <Send size={13} />
            </button>
          </div>
        </div>
      </div>
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
    </div>
  );
}
