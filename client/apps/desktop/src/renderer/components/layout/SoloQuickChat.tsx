import { ExternalLink, MessageCircle, Minus } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { useAuth } from '@/contexts/AuthContext';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { NewMakerDraftRoute } from '@/features/cc-agent/NewMakerDraftRoute';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useRunningSessionIds } from '@/hooks/useSessionRunningStatus';
import { resolveAgentIslandVisibleSessionIdFromPath } from '@/lib/agentIslandVisibleSessionRoute';
import { isOrcaWorkerSession, resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { cn } from '@/lib/utils';
import { clearSessionAttention, useSessionAttentionSnapshot } from '@/lib/sessionAttentionStore';
import { shortcutLayerOpen } from '@/features/team/useTeamShortcut';
import { SidebarQuotaEntry } from '@/components/sidebar/SidebarQuotaEntry';

import { QuickChatActions, QuickChatBar, useQuickChatRecents } from './QuickChatBar';

export function SoloQuickChat({ narrow }: { narrow: boolean }) {
  const { dataOwnerId } = useAuth();
  return <SoloQuickChatForOwner key={dataOwnerId ?? 'anonymous'} narrow={narrow} owner={dataOwnerId ?? 'anonymous'} />;
}

function SoloQuickChatForOwner({ narrow, owner }: { narrow: boolean; owner: string }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const mainSessionId = resolveAgentIslandVisibleSessionIdFromPath(pathname) ?? undefined;
  const { sessions } = useCCSessions();
  const runningSessionIds = useRunningSessionIds();
  const notifications = useSessionAttentionSnapshot();
  const { ids: visited, remember } = useQuickChatRecents('solo:' + owner);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const draftRequest = useRef(0);
  const draftScope = useId().replace(/[^a-z0-9_-]/gi, '');
  const [hasDraft, setHasDraft] = useState(false);
  const conversations = sessions
    .filter((session) => session.status === 'active' && session.source !== 'side-chat' && !isOrcaWorkerSession(session))
    .map((session) => ({
      id: session.id,
      title: session.title || t('quickChat.untitled'),
      running: runningSessionIds.has(session.id),
      unread: notifications.has(session.id),
    }));

  const close = () => setOpen(false);
  const selected = sessionId ? sessions.find((session) => session.id === sessionId) : null;
  const onNew = () => {
    if (open && !sessionId) {
      close();
      return;
    }
    if (!hasDraft) {
      draftRequest.current += 1;
      setHasDraft(true);
    }
    setSessionId(null);
    setOpen(true);
  };
  const onSelect = (id: string) => {
    if (mainSessionId === id || (open && sessionId === id)) {
      close();
      return;
    }
    clearSessionAttention(id);
    remember(id);
    setSessionId(id);
    setOpen(true);
  };
  const request = draftRequest.current;
  const onSessionCreated = useCallback((id: string) => {
    if (request !== draftRequest.current) return;
    remember(id);
    setHasDraft(false);
    setSessionId((current) => current ?? id);
  }, [remember, request]);

  useEffect(() => {
    if (!sessionId || sessionId !== mainSessionId) return;
    setOpen(false);
  }, [mainSessionId, sessionId]);

  return (
    <>
      {(hasDraft || (open && sessionId && sessionId !== mainSessionId)) && (
        <aside data-testid="solo-quick-chat-panel" aria-label={t('quickChat.ask')}
          className={cn(
            'absolute right-0 top-[46px] bottom-0 z-40 flex min-h-0 flex-col overflow-hidden border-sidebar-border bg-[var(--surface)] shadow-xl',
            narrow ? 'w-[min(460px,calc(100%_-_48px))] border-l'
              : 'bottom-[45px] right-4 top-auto h-[min(660px,calc(100%_-_100px))] w-[min(520px,calc(100%_-_32px))] rounded-xl border',
            !open && 'hidden',
          )}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.defaultPrevented || shortcutLayerOpen()) return;
            close();
          }}
          tabIndex={-1}
        >
          <div className="flex h-10 shrink-0 items-center gap-1 border-b border-sidebar-border px-3 text-sm">
            <span className="min-w-0 flex-1 truncate" title={selected?.title}>{selected?.title || t('quickChat.ask')}</span>
            {sessionId && (
              <button type="button" aria-label={t('quickChat.openFull')} title={t('quickChat.openFull')}
                className="rounded-md p-1.5 hover:bg-sidebar-item-hover"
                onClick={() => {
                  close();
                  void resolveSessionRoute(sessionId).then((route) => navigate(route));
                }}>
                <ExternalLink size={14} aria-hidden />
              </button>
            )}
            <button type="button" aria-label={t('quickChat.minimize')} title={t('quickChat.minimize')}
              className="rounded-md p-1.5 hover:bg-sidebar-item-hover" onClick={close}>
              <Minus size={16} aria-hidden />
            </button>
          </div>
          <div className={cn('min-h-0 flex-1', sessionId && 'chat-rail-compact')}>
            {sessionId && open && sessionId !== mainSessionId && (
              <CCAgentSessionView key={sessionId} sessionIdProp={sessionId} routeOwner={false} compact compactToolbar navigationMode="sidebar-embedded" />
            )}
            {hasDraft && (
              <div hidden={Boolean(sessionId)} className="h-full">
                <NewMakerDraftRoute floatingDraftKey={`__quick_chat_draft__${draftScope}_${request}`} onSessionCreated={onSessionCreated} />
              </div>
            )}
          </div>
        </aside>
      )}
      {narrow ? (
        !open && <button type="button" aria-label={t('quickChat.ask')} title={t('quickChat.ask')}
          className="absolute bottom-4 right-4 z-40 flex size-10 items-center justify-center rounded-full border border-sidebar-border bg-[var(--surface-elevated)] text-[var(--text-secondary)] shadow-lg hover:bg-sidebar-item-hover"
          onClick={() => {
            if (sessionId && sessionId !== mainSessionId) onSelect(sessionId);
            else onNew();
          }}>
          <MessageCircle size={18} aria-hidden />
        </button>
      ) : (
        <QuickChatBar leading={<SidebarQuotaEntry inFooter />}>
          <QuickChatActions conversations={conversations} visited={visited} openId={open ? sessionId : null}
            newOpen={open && !sessionId} onNew={onNew} onSelect={onSelect} />
        </QuickChatBar>
      )}
    </>
  );
}
