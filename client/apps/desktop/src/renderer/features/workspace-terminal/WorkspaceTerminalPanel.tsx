/**
 * WorkspaceTerminalPanel —— 一个工作区的终端面板（含自己的页签条）。
 *
 * 这是**唯一**渲染终端的地方，两种宿主（右栏 / 底部横条）都挂它，因此：
 *   - 同一工作区无论从哪个对话、哪种宿主打开，看到的都是同一组终端；
 *   - 切换停靠位置只是把它从一棵树挪到另一棵，PTY 与 xterm 实例都不重建
 *     （xtermPool 只存实例不存 DOM，`markAllPtyDetached` 负责让新宿主重新 attach）。
 *
 * 与 RSB 插件的关系：RSB 的 `terminal` 页签退化成「打开终端面板」的载体，其 TabBody
 * 就是这个组件；终端列表本身归工作区，不归那个页签。
 */

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelBottom, PanelRight, Plus, X } from 'lucide-react';

import { createLogger } from '@/lib/logger';
import { cn } from '@/lib/utils';
import { resolveTerminalWorkspace } from '../../../shared/terminalWorkspace';
import type { TerminalDock } from '../../../shared/terminal-bridge';
import { TerminalTabBody } from './TerminalTabBody';
import type { TabKindHostContext } from '../right-sidebar/types';
import { disposeTerminalResources } from './disposeTerminal';
import { hydrateTerminalState } from './terminalState';
import {
  addTerminal,
  closeTerminal,
  ensureHydrated,
  getBucket,
  patchTerminalState,
  setActiveTerminal,
  subscribe,
} from './store';

const log = createLogger('workspaceTerminal.panel');

interface Props {
  /** 当前会话的工作目录，用来算工作区（`awb://<名字>` / `ssh://<主机>/<目录>`）。 */
  workdir: string;
  remoteHostId: string | null;
  /** 当前停靠位置，用于在面板头部渲染「换一边」按钮。 */
  dock: TerminalDock;
  onToggleDock?: (next: TerminalDock) => void;
  /**
   * 关掉整个面板（底部横条收起 / 关掉右栏里那个终端页签）。
   * 只收面板，**不杀终端** —— 终端归工作区，收起后还在跑。
   */
  onRequestClose?: () => void;
  className?: string;
}

export function WorkspaceTerminalPanel({
  workdir,
  remoteHostId,
  dock,
  onToggleDock,
  onRequestClose,
  className,
}: Props) {
  const { t } = useTranslation();
  const workspace = useMemo(() => resolveTerminalWorkspace(workdir), [workdir]);
  const workspaceKey = workspace?.key ?? null;

  const subscribeBucket = useCallback(
    (onChange: () => void) =>
      subscribe((changed) => {
        if (changed === workspaceKey) onChange();
      }),
    [workspaceKey],
  );
  const getSnapshot = useCallback(() => getBucket(workspaceKey), [workspaceKey]);
  const bucket = useSyncExternalStore(subscribeBucket, getSnapshot);

  useEffect(() => {
    if (!workspaceKey) return;
    void ensureHydrated(workspaceKey).catch((err) => {
      log.error('terminal panel hydrate failed', { workspaceKey, err });
    });
  }, [workspaceKey]);

  // 首次进入一个没有终端的工作区：自动开一条。空面板没有可点的东西，而用户走到
  // 这里就是要一个 shell。
  const autoOpenedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!workspaceKey || !bucket.hydrated || bucket.tabs.length > 0) return;
    if (autoOpenedRef.current === workspaceKey) return;
    autoOpenedRef.current = workspaceKey;
    void addTerminal(workspaceKey).catch((err) => {
      log.error('auto-open terminal failed', { workspaceKey, err });
    });
  }, [bucket.hydrated, bucket.tabs.length, workspaceKey]);

  const handleAdd = useCallback(() => {
    if (!workspaceKey) return;
    void addTerminal(workspaceKey).catch((err) => {
      log.error('add terminal failed', { workspaceKey, err });
    });
  }, [workspaceKey]);

  const handleClose = useCallback(
    (tabId: string) => {
      if (!workspaceKey) return;
      void closeTerminal(workspaceKey, tabId)
        .then(() => {
          // 行删除成功后才收资源：删除失败会回滚（行还在），此时不能把 PTY 杀了，
          // 否则用户看到一条点开就立刻退出的终端。
          disposeTerminalResources(tabId);
        })
        .catch((err) => {
          log.error('close terminal failed', { workspaceKey, tabId, err });
        });
    },
    [workspaceKey],
  );

  const handleActivate = useCallback(
    (tabId: string) => {
      if (!workspaceKey) return;
      void setActiveTerminal(workspaceKey, tabId).catch((err) => {
        log.error('activate terminal failed', { workspaceKey, tabId, err });
      });
    },
    [workspaceKey],
  );

  if (!workspaceKey) {
    // 本机路径 / workdir 未解析：产品模式下没有「本机终端」，如实说明而不是给个
    // 打不开的按钮。
    return (
      <div
        className={cn(
          'flex flex-1 items-center justify-center px-4 text-center text-12 text-[var(--text-tertiary)]',
          className,
        )}
      >
        {t('rightSidebar.terminal.noWorkspace')}
      </div>
    );
  }

  const activeTabId = bucket.activeTabId ?? bucket.tabs[0]?.id ?? null;

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col overflow-hidden', className)}>
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-[var(--border-default)] px-2">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {bucket.tabs.map((tab, index) => {
            const active = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                className={cn(
                  'group flex h-6 shrink-0 items-center gap-1 rounded-md pl-2 pr-1 text-11',
                  active
                    ? 'bg-[var(--surface-hover)] text-[var(--text-primary)]'
                    : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]',
                )}
              >
                <button
                  type="button"
                  className="max-w-32 truncate"
                  onClick={() => handleActivate(tab.id)}
                  title={t('rightSidebar.terminal.defaultTitle')}
                >
                  {t('rightSidebar.terminal.tabOrdinal', { n: index + 1 })}
                </button>
                <button
                  type="button"
                  aria-label={t('rightSidebar.terminal.closeTab')}
                  title={t('rightSidebar.terminal.closeTab')}
                  className="flex size-4 items-center justify-center rounded opacity-0 hover:bg-[var(--surface-active)] group-hover:opacity-100"
                  onClick={() => handleClose(tab.id)}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            aria-label={t('rightSidebar.terminal.new')}
            title={t('rightSidebar.terminal.new')}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            onClick={handleAdd}
          >
            <Plus size={12} />
          </button>
        </div>
        {onToggleDock && (
          <button
            type="button"
            aria-label={t(
              dock === 'sidebar'
                ? 'rightSidebar.terminal.moveToBottom'
                : 'rightSidebar.terminal.moveToSidebar',
            )}
            title={t(
              dock === 'sidebar'
                ? 'rightSidebar.terminal.moveToBottom'
                : 'rightSidebar.terminal.moveToSidebar',
            )}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            onClick={() => onToggleDock(dock === 'sidebar' ? 'bottom' : 'sidebar')}
          >
            {dock === 'sidebar' ? <PanelBottom size={12} /> : <PanelRight size={12} />}
          </button>
        )}
        {onRequestClose && (
          <button
            type="button"
            aria-label={t('rightSidebar.terminal.close')}
            title={t('rightSidebar.terminal.close')}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            onClick={onRequestClose}
          >
            <X size={12} />
          </button>
        )}
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {!bucket.hydrated ? null : (
          // 全部挂载、只切可见性：与 RSB 规则 7 同理，切页签不该重建 xterm / 丢 scrollback。
          bucket.tabs.map((tab) => (
            <WorkspaceTerminalBody
              key={tab.id}
              tabId={tab.id}
              state={tab.state}
              active={tab.id === activeTabId}
              workspaceKey={workspaceKey}
              workdir={workdir}
              remoteHostId={remoteHostId}
            />
          ))
        )}
      </div>
    </div>
  );
}

/**
 * 单条终端的 body —— 复用 RSB 那个 TerminalTabBody，只把 ctx 换成接工作区 store 的
 * 版本（patchState 走 patchTerminalState）。这样终端本身的 create/write/resize/
 * 退出 overlay 只有一份实现。
 */
function WorkspaceTerminalBody({
  tabId,
  state,
  active,
  workspaceKey,
  workdir,
  remoteHostId,
}: {
  tabId: string;
  state: unknown;
  active: boolean;
  workspaceKey: string;
  workdir: string;
  remoteHostId: string | null;
}) {
  const ctx = useMemo<TabKindHostContext>(
    () => ({
      tabId,
      sessionId: '',
      workdir,
      remoteHostId,
      // TerminalTabBody 只用 patchState / tabId / workdir / remoteHostId，
      // 其余字段是 RSB 契约的形状要求，这里给安全的空实现。
      patchState: (patch: unknown) => {
        patchTerminalState(workspaceKey, tabId, (current) => {
          if (
            current &&
            typeof current === 'object' &&
            patch &&
            typeof patch === 'object' &&
            !Array.isArray(current) &&
            !Array.isArray(patch)
          ) {
            return { ...current, ...patch };
          }
          return patch;
        });
      },
      onVisibilityChange: () => {},
      setCloseInterceptor: () => () => {},
    }),
    [remoteHostId, tabId, workdir, workspaceKey],
  );

  // 行里的 state 可能来自更早版本 —— 交给 hydrate 收窄，别让渲染体读 undefined。
  const hydrated = useMemo(() => hydrateTerminalState(state), [state]);
  return <TerminalTabBody state={hydrated} ctx={ctx} active={active} />;
}
