/**
 * 对话窗（照 Multica chat-window）：头部（数字员工、菜单）→ 消息列表（回复上方「已工作 Ns ›」就地展开步骤、
 * 回复下方「回复用时 Ns」+ 复制；运行中是工作组实时预览 + 阶段 +「查看详情」）→ 横幅 → 排在后面的消息 → 输入框
 * （ChatComposer：附件、项目上下文、发送 / 停止）。还没发过消息时照 Solo 新会话：头像和说明、居中的输入框、
 * 下面一列开场建议，点了只填进输入框。停止一轮还没产出内容的运行，那条消息回到输入框（Multica draft restore）。
 */
import { Archive, ArchiveRestore, ArrowLeft, Bot, MessageSquareText, MoreHorizontal, Pencil, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { useTeamEvents } from '../events';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import type { TeamEmployee } from '../employees/types';
import { AttachmentCards, type UploadedBlob } from '../issues/attachments';
import { RunTranscriptDialog } from '../issues/detail/ExecutionLog';
import type { TeamRun, TeamRunMessage } from '../issues/types';
import { ChatComposer } from './ChatComposer';
import { LiveSteps, ReplyFooter, ReplyMarkdown, ReplySteps } from './ChatRunSteps';
import { chatApi, FALLBACK_STARTERS, type ChatMessage, type ChatPending, type ChatProject, type TeamChat } from './model';

function Banner({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div role="status" className="mb-2 flex items-center gap-2 rounded-md bg-[var(--surface-chip)] px-3 py-2 text-xs">
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}

function MessageBubble({ m, onDetails }: { m: ChatMessage; onDetails: (runId: string) => void }) {
  const { t } = useTranslation('teamChat');
  const { t: tRuns } = useTranslation('teamRuns');
  if (m.role === 'user') {
    // Solo 的用户气泡：实底卡片、细边框、12px 圆角、15px 正文
    return (
      <div className="flex justify-end" data-message-id={m.id} data-role="user">
        <div className="flex max-w-[min(488px,85%)] flex-col items-end gap-2">
          <div className="min-w-0 max-w-full whitespace-pre-wrap rounded-xl border border-[var(--msg-user-border)] bg-[var(--msg-user-bg)] px-4 py-3 text-15 leading-[1.6] text-[var(--msg-user-text)] [overflow-wrap:anywhere]">
            {m.content}
          </div>
          <AttachmentCards attachments={m.attachments} />
        </div>
      </div>
    );
  }
  const failed = Boolean(m.failure_reason);
  const stopped = m.content === 'Stopped.';
  return (
    <div className="flex min-w-0 flex-col gap-2" data-message-id={m.id} data-role="assistant">
      {m.run_id && <ReplySteps runId={m.run_id} durationMs={m.elapsed_ms ?? undefined} reply={m.content} onDetails={onDetails} />}
      {failed ? (
        <div className="rounded-md bg-[var(--error-bg)] px-3 py-2 text-sm text-[var(--error-fg)]">
          <div className="font-medium">
            {t('failure.generic')} · {tRuns(`failure.${m.failure_reason}`, { defaultValue: m.failure_reason })}
          </div>
          {m.content && <p className="mt-1 whitespace-pre-wrap text-xs">{m.content}</p>}
        </div>
      ) : stopped ? (
        <p className="text-13 text-[var(--text-tertiary)]">{t('message.stopped')}</p>
      ) : (
        <ReplyMarkdown content={m.content} />
      )}
      <AttachmentCards attachments={m.attachments} />
      {!stopped && !failed && <ReplyFooter elapsedMs={m.elapsed_ms} text={m.content} />}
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
  onBack,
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
  /** 窄窗口里对话列表收起时，头部的「返回对话列表」 */
  onBack?: () => void;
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
  const setProject = (next: string | null) => {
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
  const title = chat ? chat.title || t('untitled') : t('window.newChat');

  const composer = (
    <ChatComposer
      spaceId={spaceId}
      value={input}
      onChange={setInput}
      attachments={attachments}
      onAttachments={setAttachments}
      name={name}
      engine={employee?.engine}
      disabled={Boolean(blocked)}
      running={Boolean(headRun)}
      sending={sending}
      error={error}
      projects={projects}
      projectId={projectId}
      onProject={setProject}
      onSend={() => void send()}
      onStop={() => void stop()}
      autoFocus={empty}
    />
  );

  const banner = blocked && (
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
  );

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      <header
        className={cn(
          'flex h-12 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-4',
          window.electronAPI?.platform !== 'darwin' && 'pr-36',
        )}
        style={WINDOW_DRAG_STYLE}
      >
        {onBack && (
          <button
            type="button"
            aria-label={t('list.back')}
            title={t('list.back')}
            style={WINDOW_NO_DRAG_STYLE}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            onClick={onBack}
          >
            <ArrowLeft size={15} />
          </button>
        )}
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
                const next = e.currentTarget.value.trim();
                if (next && next !== chat.title) void act(() => chatApi.update(chat.id, { title: next }));
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
                if (e.key === 'Escape') setRenaming(false);
              }}
            />
          ) : (
            <div className="truncate text-sm font-medium" title={title}>
              {title}
            </div>
          )}
          <div className="truncate text-xs text-[var(--text-tertiary)]" title={name}>
            {name}
          </div>
        </div>
        {chat && (
          <div className="flex shrink-0 items-center gap-1" style={WINDOW_NO_DRAG_STYLE}>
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
              <DropdownMenuContent align="end" className="max-w-64">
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
                {chat.status === 'archived' ? (
                  <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void remove()}>
                    <Trash2 size={14} /> {t('menu.delete')}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuLabel className="text-xs font-normal text-[var(--text-tertiary)]">{t('menu.deleteHint')}</DropdownMenuLabel>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </header>

      {empty && empId ? (
        // 照 Solo 新会话：说明、输入框、开场建议整组放在页面中部
        <div className="flex min-h-0 flex-1 flex-col overflow-auto px-4">
          <div className="m-auto flex w-full max-w-3xl flex-col py-8" aria-label={t('starters.title')}>
            <div className="mb-4 flex items-center gap-3">
              {/* 头像垫一层实底，深色壁纸上也看得见 */}
              <span className="shrink-0 rounded-[10px] border border-[var(--chat-input-border)] bg-[var(--chat-input-bg)] p-1">
                <EmployeeAvatar avatar={avatar} name={name} size={40} />
              </span>
              <div className="min-w-0">
                <div className="truncate text-xl font-semibold" title={name}>
                  {name}
                </div>
                <p className="text-sm text-[var(--text-secondary)]">{t('window.emptyHint')}</p>
              </div>
            </div>
            {banner}
            {composer}
            {!blocked && (
              <div className="mt-4 flex flex-col items-start gap-px">
                {shownStarters.map((s, i) => (
                  <button
                    key={i}
                    type="button"
                    title={s.prompt}
                    className="inline-flex h-[38px] max-w-full items-center gap-2.5 rounded-full px-3 text-14 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                    onClick={() => setInput(s.prompt)}
                  >
                    <MessageSquareText size={16} strokeWidth={2} className="shrink-0" />
                    <span className="min-w-0 truncate">{s.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-auto px-4 py-4" aria-label={t('window.messages')}>
            <div className="mx-auto flex max-w-3xl flex-col gap-5">
              {cursor && (
                <button type="button" className="self-center text-xs text-[var(--text-tertiary)] hover:underline" onClick={() => void loadOlder()}>
                  {t('window.loadOlder')}
                </button>
              )}
              {messages.map((m) => (
                <MessageBubble key={m.id} m={m} onDetails={openDetails} />
              ))}
              {pending?.run_id && <LiveSteps pending={pending} runMessages={runMessages} onDetails={() => openDetails(pending.run_id!)} />}
              <div ref={bottom} />
            </div>
          </div>

          <div className="shrink-0 px-4 pb-4">
            <div className="mx-auto max-w-3xl">
              {banner}
              {pending && pending.queued.length > 0 && (
                <div className="mb-2 rounded-md border border-[var(--border-default)] bg-[var(--chat-input-bg)]" aria-label={t('queue.title')}>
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
              {composer}
            </div>
          </div>
        </>
      )}
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
    </div>
  );
}
