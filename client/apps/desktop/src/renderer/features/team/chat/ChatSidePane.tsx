import { useQuery } from '@tanstack/react-query';
import { MessagesSquare } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { RightSidebarToggle } from '@/components/layout/RightSidebarToggle';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useHorizontalResize } from '@/hooks/useHorizontalResize';
import type { ChatQuote } from '@/lib/chatQuotes';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { TabBar } from '@/features/right-sidebar/TabBar';
import { SidebarTabOverview } from '@/features/right-sidebar/TabOverview';
import { commentDrafts, draftKeys } from '../comments/drafts';
import type { ChatComposerHandle } from './ChatComposer';
import type { TeamEmployee } from '../employees/types';
import { useTeamEvents } from '../events';
import { teamQueryClient } from '../query/client';
import { chatPendingOptions } from '../query/chatDetail';
import { ChatWindow } from './ChatWindow';
import { chatApi, type ChatProject, type TeamChat } from './model';

export interface SideChatRequest {
  parentId: string;
  create: (targetId: string) => Promise<TeamChat>;
  quote?: ChatQuote;
  quoteToMain: (quote: ChatQuote) => void;
}

interface SideTab {
  id: string;
  chat?: TeamChat;
  quote?: ChatQuote;
  running?: boolean;
  unread?: boolean;
}

interface SideTabs {
  tabs: SideTab[];
  activeId: string;
}

const newTab = (quote?: ChatQuote): SideTab => ({
  id: 'tchat_' + crypto.randomUUID().replaceAll('-', ''),
  quote,
});

interface SidePaneProps {
  parent: TeamChat;
  request: SideChatRequest;
  employee: TeamEmployee | undefined;
  employees: TeamEmployee[];
  projects: ChatProject[];
  visible: boolean;
  onCollapse: () => void;
  onPickEmployee: (id: string) => void;
  onOpenEmployee: (id: string) => void;
  onSaved: (chat: TeamChat) => void;
}

export function ChatSidePane({
  parent, request, employee, employees, projects, visible, onCollapse, onSaved, onPickEmployee, onOpenEmployee,
}: SidePaneProps) {
  const { t } = useTranslation();
  const [initial] = useState(() => newTab(request.quote));
  const [state, setState] = useState<SideTabs>({ tabs: [initial], activeId: initial.id });
  const [expanded, setExpanded] = useState(false);
  const pane = useRef<HTMLElement>(null);
  const lookup = useRef<Promise<TeamChat[]> | null>(null);
  const appliedRequest = useRef(request);
  const closedAtOpen = useRef<Set<string>>(undefined);
  const { width, isDragging, handleDragStart, resetWidth, setWidth } = useHorizontalResize({
    storageKey: 'team.sideChatWidth',
    defaultWidth: 395,
    minWidth: 280,
    maxWidth: 1600,
    invert: true,
  });

  const closedKey = 'team.closedSideTabs:' + parent.space_id + ':' + parent.id;
  const [closedIds, setClosedIds] = useState(() => {
    try { return new Set<string>(JSON.parse(sessionStorage.getItem(closedKey) ?? '[]')); }
    catch { return new Set<string>(); }
  });

  closedAtOpen.current ??= closedIds;

  const load = useCallback(() => {
    lookup.current ??= chatApi.sideChats(parent.id).catch((error) => {
      lookup.current = null;
      throw error;
    });
    return lookup.current;
  }, [parent.id]);

  useEffect(() => {
    let live = true;
    void load().then((saved) => {
      if (!live) return;
      const [first, ...remaining] = saved.filter((chat) => !closedAtOpen.current?.has(chat.id));
      if (!first) return;
      setState((current) => ({
        ...current,
        tabs: [
          ...current.tabs.map((tab) => tab.id === initial.id && !tab.chat ? { ...tab, chat: first } : tab),
          ...remaining.map((chat) => ({ id: chat.id, chat, unread: chat.has_unread })),
        ],
      }));
    }, () => {});
    return () => { live = false; };
  }, [load, initial.id]);

  useEffect(() => {
    if (appliedRequest.current === request) return;
    appliedRequest.current = request;
    setState((current) => {
      if (!current.tabs.length) {
        const tab = newTab(request.quote);
        return { tabs: [tab], activeId: tab.id };
      }
      if (!request.quote) return current;
      return { ...current, tabs: current.tabs.map((tab) =>
        tab.id === current.activeId ? { ...tab, quote: request.quote } : tab) };
    });
  }, [request]);

  const update = useCallback((id: string, patch: Partial<SideTab> | ((tab: SideTab) => Partial<SideTab>)) => {
    setState((current) => ({
      ...current,
      tabs: current.tabs.map((tab) => tab.id === id ? { ...tab, ...(typeof patch === 'function' ? patch(tab) : patch) } : tab),
    }));
  }, []);

  const closeTabs = (ids: ReadonlySet<string>) => {
    const removed = state.tabs.filter((tab) => ids.has(tab.id));
    const nextClosed = new Set(closedIds);
    for (const tab of removed) {
      if (tab.chat) nextClosed.add(tab.chat.id);
      else nextClosed.add(tab.id);
    }
    setClosedIds(nextClosed);
    try { sessionStorage.setItem(closedKey, JSON.stringify([...nextClosed])); } catch { /* Keep the in-memory state. */ }
    const tabs = state.tabs.filter((tab) => !ids.has(tab.id));
    const at = state.tabs.findIndex((tab) => tab.id === state.activeId);
    const activeId = ids.has(state.activeId) ? tabs[Math.min(at, tabs.length - 1)]?.id ?? '' : state.activeId;
    setState({ tabs, activeId });
    if (!tabs.length) onCollapse();
  };

  useTeamEvents((event) => {
    const id = event.payload?.chat_id;
    const tab = state.tabs.find((entry) => entry.chat?.id === id);
    if (!tab?.chat || (event.space_id ?? event.payload?.space_id) !== parent.space_id) return;
    if (event.type === 'chat:session_deleted') closeTabs(new Set([tab.id]));
    if (event.type === 'chat:session_created' || event.type === 'chat:session_updated') {
      const chat = event.payload?.chat as TeamChat | undefined;
      if (!chat || chat.id !== tab.chat.id) return;
      if (chat.side_parent_id !== parent.id || chat.status === 'archived') closeTabs(new Set([tab.id]));
      else update(tab.id, (current) => ({
        chat: {
          ...chat,
          side_can_save: current.chat?.side_can_save || chat.side_can_save,
          side_saved: current.chat?.side_saved || chat.side_saved,
        },
      }));
    }
    if (event.type === 'chat:done') {
      update(tab.id, { running: false, unread: Boolean(event.payload?.message && (!visible || tab.id !== state.activeId)) });
    }
  });

  const add = () => {
    const tab = newTab();
    setState((current) => ({ tabs: [...current.tabs, tab], activeId: tab.id }));
  };

  const activate = (id: string) => setState((current) => ({
    activeId: id,
    tabs: current.tabs.map((tab) => tab.id === id ? { ...tab, unread: false } : tab),
  }));

  const label = t('rightSidebar.tabs.kinds.sideChat');
  const tabPresentation = (tab: SideTab) => ({
    title: tab.chat?.title?.trim() || label,
    icon: tab.running ? <Spinner size={13} /> : tab.unread
      ? <span className="inline-block size-2 rounded-full bg-[var(--accent-cta-bg)]" />
      : <MessagesSquare size={13} />,
  });
  const isMac = window.electronAPI?.platform === 'darwin';
  return (
    <aside
      ref={pane}
      aria-label={label}
      className={cn('team-chat-side-pane flex min-h-0 flex-col border-l border-[var(--border-default)] bg-[var(--panel-bg)]',
        isDragging && 'select-none cursor-col-resize')}
      data-expanded={expanded || undefined}
      style={{ '--team-chat-side-width': `${width}px`, display: visible ? undefined : 'none' } as CSSProperties}
    >
      {!expanded && (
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
      )}
      <div
        className={cn('flex h-[46px] shrink-0 items-center justify-end border-b border-[var(--border-default)]',
          isMac ? 'pr-2' : 'pr-[98px]')}
        style={WINDOW_DRAG_STYLE}
      >
        {/* TeamLayout owns the three caption buttons. Leave 88px for them, 8px
            at the window edge, and the 2px gap used by the Solo toolbar. */}
        <div style={WINDOW_NO_DRAG_STYLE}>
          <RightSidebarToggle size="toolbar" captionSpacing={!isMac} collapsed={false} onToggle={onCollapse} />
        </div>
      </div>
      <TabBar
        tabs={state.tabs.map((tab) => ({ id: tab.id, kind: 'side-chat', state: tab }))}
        activeTabId={state.activeId}
        onActivate={activate}
        onClose={(id) => closeTabs(new Set([id]))}
        onCloseOthers={(id) => closeTabs(new Set(state.tabs.filter((tab) => tab.id !== id).map((tab) => tab.id)))}
        onCloseAll={() => closeTabs(new Set(state.tabs.map((tab) => tab.id)))}
        onReorder={(ids) => setState((current) => ({
          ...current, tabs: ids.flatMap((id) => current.tabs.filter((tab) => tab.id === id)),
        }))}
        onAdd={add}
        onAddDirect={add}
        getPresentation={({ state: tab }) => tabPresentation(tab as SideTab)}
        overview={state.tabs.length > 0 && (
          <SidebarTabOverview items={state.tabs.map((tab) => {
            const { title, icon } = tabPresentation(tab);
            return {
              id: tab.id,
              title,
              icon,
              searchText: title,
              active: state.activeId === tab.id,
              openedAt: null,
              onActivate: () => activate(tab.id),
              onClose: () => closeTabs(new Set([tab.id])),
            };
          })} />
        )}
        showWindowControls
        chromeWindowDrag={false}
        isMaximized={expanded}
        onMaximize={() => setExpanded((current) => !current)}
      />
      {state.tabs.map((tab) => (
        <div key={tab.id} hidden={tab.id !== state.activeId}
          className={cn('min-h-0 min-w-0 flex-1', tab.id === state.activeId && 'flex')}>
          <SideChatBody
            tab={tab}
            active={visible && tab.id === state.activeId}
            draftId={'side:' + (tab.id === initial.id ? parent.id : tab.id)}
            parent={parent}
            employee={employee}
            employees={employees}
            projects={projects}
            onPickEmployee={onPickEmployee}
            onOpenEmployee={onOpenEmployee}
            onSaved={(saved) => { update(tab.id, { chat: saved }); onSaved(saved); }}
            onDeleted={() => closeTabs(new Set([tab.id]))}
            onCreate={async () => {
              if (tab.id === initial.id) {
                const existing = (await load()).find((chat) => !closedIds.has(chat.id));
                if (existing) return existing;
              }
              return request.create(tab.id);
            }}
            onTabUpdate={update}
            onSent={(chat) => update(tab.id, { chat: { ...chat, side_can_save: true }, running: true })}
            onQuoteToMain={(quote) => {
              if (pane.current && getComputedStyle(pane.current).position === 'absolute') onCollapse();
              request.quoteToMain(quote);
            }}
          />
        </div>
      ))}
    </aside>
  );
}

function SideChatBody({
  tab, active, draftId, parent, employee, employees, projects, onPickEmployee, onOpenEmployee, onSaved, onDeleted, onCreate, onSent, onQuoteToMain, onTabUpdate,
}: Pick<SidePaneProps, 'parent' | 'employee' | 'employees' | 'projects' | 'onPickEmployee' | 'onOpenEmployee' | 'onSaved'> & {
  tab: SideTab;
  active: boolean;
  draftId: string;
  onDeleted: () => void;
  onCreate: () => Promise<TeamChat>;
  onSent: (chat: TeamChat) => void;
  onTabUpdate: (id: string, patch: Partial<SideTab>) => void;
  onQuoteToMain: (quote: ChatQuote) => void;
}) {
  const { t } = useTranslation();
  const [chatId, setChatId] = useState(tab.chat?.id);
  const [saving, setSaving] = useState(false);
  const composer = useRef<ChatComposerHandle>(null);
  const sendStarted = useRef(false);
  const restoredId = tab.chat?.id;
  const chat = chatId ? tab.chat ?? null : null;

  const { data: pending } = useQuery(chatPendingOptions(chatId ?? ''), teamQueryClient);
  useEffect(() => {
    if (pending) onTabUpdate(tab.id, { running: Boolean(pending.run_id) });
  }, [pending, tab.id, onTabUpdate]);

  useEffect(() => {
    if (!restoredId || chatId || sendStarted.current) return;
    composer.current?.flushDraft();
    const source = draftKeys.chat(parent.space_id, draftId);
    if (commentDrafts.get(source).chatSubmission) return;
    commentDrafts.moveChatDraft(source, draftKeys.chat(parent.space_id, restoredId));
    setChatId(restoredId);
  }, [restoredId, chatId, parent.space_id, draftId]);

  const save = async () => {
    if (!chat || saving) return;
    setSaving(true);
    try { onSaved(await chatApi.saveSideChat(chat.id)); }
    catch { toast.error(t('rightSidebar.tabs.sideChat.saveFailed')); }
    finally { setSaving(false); }
  };

  return (
    <ChatWindow
      spaceId={parent.space_id}
      chat={chat}
      employee={employee}
      employees={employees}
      projects={chat ? projects : []}
      onPickEmployee={onPickEmployee}
      composerRef={composer}
      incomingQuote={tab.quote}
      onSendStart={() => { sendStarted.current = true; }}
      newDraftId={draftId}
      onCreate={onCreate}
      onSent={(sent) => { setChatId(sent.id); onSent(sent); }}
      onDeleted={onDeleted}
      onOpenEmployee={onOpenEmployee}
      dock
      constrainComposer
      hideHeader
      startFocused={active}
      viewActive={active}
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
      onQuoteToMain={onQuoteToMain}
    />
  );
}
