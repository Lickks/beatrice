import { X } from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { useHorizontalResize } from '@/hooks/useHorizontalResize';
import type { ChatQuote } from '@/lib/chatQuotes';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { commentDrafts, draftKeys } from '../comments/drafts';
import type { ChatComposerHandle } from './ChatComposer';
import type { TeamEmployee } from '../employees/types';
import { useTeamEvents } from '../events';
import { ChatWindow } from './ChatWindow';
import { chatApi, type ChatProject, type TeamChat } from './model';

export interface SideChatRequest {
  parentId: string;
  create: () => Promise<TeamChat>;
  quote?: ChatQuote;
  quoteToMain: (quote: ChatQuote) => void;
}

export function ChatSidePane({
  parent, request, employee, employees, projects, onClose, onSaved, onPickEmployee, onOpenEmployee,
}: {
  parent: TeamChat;
  request: SideChatRequest;
  employee: TeamEmployee | undefined;
  employees: TeamEmployee[];
  projects: ChatProject[];
  onClose: () => void;
  onPickEmployee: (id: string) => void;
  onOpenEmployee: (id: string) => void;
  onSaved: (chat: TeamChat) => void;
}) {
  const { t } = useTranslation();
  const [chat, setChat] = useState<TeamChat | null>(null);
  const [saving, setSaving] = useState(false);
  const pane = useRef<HTMLElement>(null);
  const composer = useRef<ChatComposerHandle>(null);
  const sendStarted = useRef(false);
  const lookup = useRef<Promise<TeamChat | null> | null>(null);
  const draftId = 'side:' + parent.id;
  const { width, isDragging, handleDragStart, resetWidth, setWidth } = useHorizontalResize({
    storageKey: 'team.sideChatWidth',
    defaultWidth: 395,
    minWidth: 280,
    maxWidth: 1600,
    invert: true,
  });

  useEffect(() => {
    let live = true;
    // Only look up a previously created conversation while the editor is already available.
    lookup.current ??= chatApi.sideChat(parent.id);
    void lookup.current.then((child) => {
      if (!live || !child || sendStarted.current) return;
      composer.current?.flushDraft();
      const source = draftKeys.chat(parent.space_id, draftId);
      // Keep a pending submission and its idempotency key together until it is retried.
      if (commentDrafts.get(source).chatSubmission) return;
      commentDrafts.moveChatDraft(source, draftKeys.chat(parent.space_id, child.id));
      setChat(child);
    }, () => {
      if (live) lookup.current = null;
    });
    return () => { live = false; };
  }, [parent.id, parent.space_id, draftId]);

  useTeamEvents((event) => {
    const payload = event.payload;
    if (!chat || (event.space_id ?? payload?.space_id) !== chat.space_id || payload?.chat_id !== chat.id) return;
    if (event.type === 'chat:session_deleted') onClose();
    if (event.type === 'chat:session_created' || event.type === 'chat:session_updated') {
      const updated = payload.chat as TeamChat | undefined;
      if (!updated || updated.id !== chat.id) return;
      if (updated.side_parent_id !== parent.id || updated.status === 'archived') onClose();
      else setChat((current) => current && {
        ...updated,
        side_can_save: current.side_can_save || updated.side_can_save,
        side_saved: current.side_saved || updated.side_saved,
      });
    }
  });

  const save = async () => {
    if (!chat || saving) return;
    setSaving(true);
    try {
      const saved = await chatApi.saveSideChat(chat.id);
      setChat(saved);
      onSaved(saved);
    } catch {
      toast.error(t('rightSidebar.tabs.sideChat.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const label = t('rightSidebar.tabs.kinds.sideChat');
  const title = (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <span className="truncate text-sm font-medium">{label}</span>
    </div>
  );
  const close = (
    <button
      type="button"
      className="flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-[var(--surface-hover)]"
      aria-label={t('rightSidebar.tabs.sideChat.close')}
      style={WINDOW_NO_DRAG_STYLE}
      onClick={onClose}
    >
      <X size={15} />
    </button>
  );

  return (
    <aside
      ref={pane}
      aria-label={label}
      className={cn('team-chat-side-pane flex min-h-0 flex-col border-l border-[var(--border-default)] bg-[var(--panel-bg)]',
        isDragging && 'select-none cursor-col-resize')}
      style={{ '--team-chat-side-width': `${width}px` } as CSSProperties}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('dock.resize', { ns: 'teamChat' })}
        className="group absolute inset-y-0 left-0 z-10 flex w-[5px] cursor-col-resize justify-start"
        onPointerDown={(event) => {
          const actual = pane.current?.offsetWidth;
          if (actual && actual < width && actual >= 280) setWidth(actual);
          handleDragStart(event);
        }}
        onDoubleClick={resetWidth}
        style={WINDOW_NO_DRAG_STYLE}
      >
        <div className="h-full w-px bg-transparent transition-colors group-hover:bg-[var(--settings-section-desc)]" />
      </div>
      <ChatWindow
        spaceId={parent.space_id}
        chat={chat}
        employee={employee}
        employees={employees}
        projects={chat ? projects : []}
        onPickEmployee={onPickEmployee}
        composerRef={composer}
        incomingQuote={request.quote}
        onSendStart={() => { sendStarted.current = true; }}
        newDraftId={draftId}
        onCreate={async () => {
          const existing = await (lookup.current ?? chatApi.sideChat(parent.id));
          return existing ?? request.create();
        }}
        onSent={(sent) => setChat((current) => ({ ...(current ?? sent), side_can_save: true }))}
        onDeleted={onClose}
        onOpenEmployee={onOpenEmployee}
        dock
        constrainComposer
        startFocused
        headerTitle={title}
        headerActions={close}
        headerBelow={(
          <div className="flex min-h-8 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-3 py-1 text-xs text-[var(--text-tertiary)]">
            <span className="min-w-0 flex-1 truncate" title={parent.title}>
              {parent.title ? t('rightSidebar.tabs.sideChat.derivedFrom', { title: parent.title }) : t('rightSidebar.tabs.sideChat.derivedFromUnknown')}
            </span>
            {chat?.side_saved ? (
              <span className="shrink-0">{t('rightSidebar.tabs.sideChat.saved')}</span>
            ) : chat?.side_can_save && (
              <Button variant="secondary" size="xxs" compact type="button" className="shrink-0" loading={saving} onClick={() => void save()}>
                {t('rightSidebar.tabs.sideChat.saveToSidebar')}
              </Button>
            )}
          </div>
        )}
        onQuoteToMain={(quote) => {
          if (pane.current && getComputedStyle(pane.current).position === 'absolute') onClose();
          request.quoteToMain(quote);
        }}
      />
    </aside>
  );
}
