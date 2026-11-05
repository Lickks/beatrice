/**
 * 右下角浮动对话（照 Multica floating-chat / chat-fab / chat-window）：Team 布局内容区右下角一个圆形浮钮，所有 Team 页面共用，
 * 点开弹出对话面板（浮钮这时收起）。面板里就是任务页「问员工」那份对话（DockChatPanel），区别：
 * - 不绑任务，第一条消息不带任务引用
 * - 打开时接着上次在浮动面板里用的那段对话（按团队空间记在本机），没有就是新对话，默认员工见 defaultChatEmployee
 * - 固定 380 × 600（放不下就缩），窄窗口（< 1100px）改成贴右侧的全高抽屉，不挡主要内容；Esc 关闭
 * - 浮钮：有在跑的对话时轻轻闪动，有未读回复时右上角亮点；悬停提示区分默认 / 未读 / 运行中，带快捷键（Ctrl/⌘J 开关）
 * 出不出由 floatingChatStore 决定：设置里关了、在「对话」页、任务详情的「问员工」开着时都不出。
 */
import { useQuery } from '@tanstack/react-query';
import { MessageCircle } from 'lucide-react';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';

import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { teamPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { chatListOptions, chatPendingOptions, employeeListOptions } from '../query/queries';
import { shortcutLayerOpen } from '../useTeamShortcut';
import { useNarrowWindow } from '../useNarrowWindow';
import { DockChatPanel } from './DockChatPanel';
import {
  lastFloatingChat,
  rememberFloatingChat,
  setFloatingChatOpen,
  useFloatingChatState,
  useFloatingChatVisible,
} from './floatingChatStore';
import { useChatUnread } from './useChatUnread';

/** 浮钮占的位置：边距 + 直径 + 与页面内容的间隙。TeamLayout 把它设成 `--chat-launcher-clearance`，贴右下角的东西据此让位 */
export const CHAT_LAUNCHER_CLEARANCE = '4.5rem';

function FloatingFab({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation('teamChat');
  const running = (useQuery(chatPendingOptions(spaceId), teamQueryClient).data?.length ?? 0) > 0;
  const unread = useChatUnread(spaceId, null);
  const keys = useAppShortcutDisplay('team-toggle-chat');
  const label = running ? t('floating.running') : unread > 0 ? t('floating.unread', { count: unread }) : t('floating.default');
  return (
    <TeamTip text={label} keys={keys}>
      <button
        type="button"
        aria-label={label}
        data-floating-chat="fab"
        data-running={running || undefined}
        data-unread={unread > 0 || undefined}
        onClick={() => setFloatingChatOpen(true)}
        className={cn(
          'absolute bottom-4 right-4 z-40 flex size-10 items-center justify-center rounded-full border border-[var(--border-default)]',
          'bg-[var(--surface-elevated)] text-[var(--text-secondary)] shadow-lg hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          running && 'animate-pulse',
        )}
      >
        <MessageCircle size={18} />
        {unread > 0 && (
          <span
            aria-hidden
            data-floating-chat-dot
            className="absolute right-0 top-0 size-2.5 rounded-full bg-[var(--accent-cta-bg-pure)] ring-2 ring-[var(--surface-elevated)]"
          />
        )}
      </button>
    </TeamTip>
  );
}

function FloatingPanel({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation('teamChat');
  const narrow = useNarrowWindow();
  const close = () => setFloatingChatOpen(false);
  return (
    // 不能加 role="dialog"：useTeamShortcut 把页面上有 dialog 当成「有弹窗开着」，单键快捷键会全部让路
    <aside
      aria-label={t('floating.title')}
      data-floating-chat={narrow ? 'drawer' : 'panel'}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented && !shortcutLayerOpen()) close();
      }}
      className={cn(
        'absolute z-40 flex flex-col overflow-hidden border-[var(--border-default)] bg-[var(--surface)]',
        narrow
          ? 'inset-y-0 right-0 w-[min(420px,calc(100%-48px))] border-l shadow-xl'
          : 'bottom-4 right-4 h-[min(600px,calc(100%-4rem))] w-[min(380px,calc(100%-2rem))] rounded-xl border shadow-xl',
      )}
    >
      <DockChatPanel
        pickChat={(chats) => {
          const last = lastFloatingChat(spaceId);
          return chats.find((c) => c.id === last && c.status === 'active')?.id ?? null;
        }}
        newDraftId="new:floating"
        // 窄窗口的抽屉顶着窗口右上角（给窗口按钮让位）；宽窗口的浮窗在页面中间
        windowChrome={narrow}
        onChatChange={(id) => rememberFloatingChat(spaceId, id)}
        offerBeatrice
        onClose={close}
      />
    </aside>
  );
}

export function FloatingChat() {
  const spaceId = useTeamSpaceId();
  const { pathname } = useLocation();
  const visible = useFloatingChatVisible(pathname, teamPath(spaceId, 'chat'));
  const { open } = useFloatingChatState();
  // 浮钮出来就先取对话列表和员工，点开时面板直接有内容（冷开不用等两趟请求）
  useEffect(() => {
    if (!visible || !spaceId) return;
    void teamQueryClient.prefetchQuery(chatListOptions(spaceId));
    void teamQueryClient.prefetchQuery(employeeListOptions(spaceId));
  }, [visible, spaceId]);
  if (!visible) return null;
  return open ? <FloatingPanel spaceId={spaceId} /> : <FloatingFab spaceId={spaceId} />;
}
