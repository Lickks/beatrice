import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import type { ChatQuote } from '@/lib/chatQuotes';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import type { TeamEmployee } from '../employees/types';
import { useTeamEvents } from '../events';
import { ChatWindow } from './ChatWindow';
import { chatApi, type ChatProject, type TeamChat } from './model';

export interface SideChatRequest {
  parentId: string;
  load: () => Promise<TeamChat | null>;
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
  const [error, setError] = useState<'needsCompletedTurn' | 'createFailed' | null>(null);
  const [saving, setSaving] = useState(false);
  const pane = useRef<HTMLElement>(null);
  const opening = useRef<Promise<TeamChat | null> | null>(null);

  useEffect(() => {
    let live = true;
    opening.current ??= request.load();
    void opening.current.then(
      (child) => {
        if (!live) return;
        if (child) setChat(child);
        else setError('needsCompletedTurn');
      },
      () => { if (live) setError('createFailed'); },
    );
    return () => { live = false; };
  }, [request]);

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
      <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{t('rightSidebar.tabs.sideChat.private')}</span>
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
    <aside ref={pane} className="team-chat-side-pane flex min-h-0 flex-col border-l border-[var(--border-default)] bg-[var(--surface)]" aria-label={label}>
      {chat ? (
        <ChatWindow
          spaceId={parent.space_id}
          chat={chat}
          employee={employee}
          employees={employees}
          projects={projects}
          onPickEmployee={onPickEmployee}
          onCreate={async () => chat}
          onSent={() => setChat((current) => current && { ...current, side_can_save: true })}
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
              {chat.side_saved ? (
                <span className="shrink-0">{t('rightSidebar.tabs.sideChat.saved')}</span>
              ) : chat.side_can_save && (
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
      ) : (
        <>
          <header
            className={cn('flex h-12 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-4',
              window.electronAPI?.platform !== 'darwin' && 'pr-36')}
            style={WINDOW_DRAG_STYLE}
          >
            {title}{close}
          </header>
          <div role={error ? 'alert' : 'status'} className="flex min-h-0 flex-1 items-center justify-center gap-2 px-4 text-center text-sm text-[var(--text-secondary)]">
            {!error && <Spinner size={14} />}
            {t(`rightSidebar.tabs.sideChat.${error ?? 'creating'}`)}
          </div>
        </>
      )}
    </aside>
  );
}
