/**
 * terminal plugin —— RSB 里的「终端」页签。
 *
 * 这个页签本身不再持有终端：它只是**工作区终端面板在右栏的宿主**。终端列表归工作区
 * （见 features/workspace-terminal/store.ts），所以：
 *   - 同一工作区的两个对话打开这个页签，看到的是同一组终端；
 *   - 换到别的工作区，看到的是那台机器的终端；
 *   - 关掉这个页签只是收起面板，终端照旧在跑（`onRequestClose` 不杀 PTY）。
 *
 * 因此它是**单例** kind —— 一个工作区只该有一个终端面板。底部横条是同一个面板的
 * 另一个宿主，两者由用户的停靠偏好二选一（见 TerminalDockHost）。
 */

import { Terminal as TerminalIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';
import { WorkspaceTerminalPanel } from '@/features/workspace-terminal/WorkspaceTerminalPanel';
import { useTerminalDock } from '@/features/workspace-terminal/useTerminalDock';

/** 页签状态：终端本体已搬到工作区，这里没有需要持久化的东西。 */
export interface TerminalState {
  /** 用户自定义 tab title（v1 不开放 UI 修改，留扩展） */
  title: string;
}

const DEFAULT_STATE: TerminalState = { title: '' };

function TerminalTabPillTitle({ state, t }: { state: TerminalState; t: TFunction }) {
  if (state.title) return <>{state.title}</>;
  return <>{t('rightSidebar.terminal.defaultTitle')}</>;
}

function TerminalTabPillIcon() {
  return <TerminalIcon size={13} />;
}

/**
 * TabBody —— 直接把工作区终端面板挂进右栏。
 *
 * 停靠偏好是 bottom 时这里渲染一句「终端在底部」而不是再挂一份面板：同一个面板
 * 同时挂在两处会让同一个 xterm 被两个 DOM 争用（xtermPool 一个实例只有一个
 * root element），也会让 PTY 输出被写进不可见的那一份。
 */
function TerminalTabBody({ ctx }: { ctx: { workdir: string; remoteHostId: string | null } }) {
  const { dock, setDock } = useTerminalDock();
  if (dock === 'bottom') {
    // 终端停靠在底部时这个页签不渲染面板 —— 同一个 xterm 只能有一个 DOM 宿主，
    // 两处同时挂会把输出写进不可见的那一份。这里给一个回右栏的入口。
    return <TerminalDockedElsewhere onSwitch={() => setDock('sidebar')} />;
  }
  return (
    <WorkspaceTerminalPanel
      workdir={ctx.workdir}
      remoteHostId={ctx.remoteHostId}
      dock="sidebar"
      onToggleDock={(next) => setDock(next)}
    />
  );
}

function TerminalDockedElsewhere({ onSwitch }: { onSwitch: () => void }) {
  // 文案在组件内取，避免给 plugin 顶层引入 i18n 依赖。
  const { t } = useTranslation();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-12 text-[var(--text-tertiary)]">
      <span>{t('rightSidebar.terminal.dockedAtBottom')}</span>
      <button
        type="button"
        className="rounded-md border border-[var(--border-default)] px-2 py-1 text-11 hover:bg-[var(--surface-hover)]"
        onClick={onSwitch}
      >
        {t('rightSidebar.terminal.moveToSidebar')}
      </button>
    </div>
  );
}

const plugin: TabKindPlugin<TerminalState> = {
  kind: 'terminal',
  menu: {
    kind: 'terminal',
    labelKey: 'rightSidebar.tabs.kinds.terminal',
    icon: TerminalIcon,
    order: 30, // file-browser=10, web-browser=20, terminal=30
    enabled: true,
    // 一个工作区一个终端面板：已有页签时菜单显示「已打开」并切过去。
    singleton: true,
  },
  TabPillTitle: TerminalTabPillTitle,
  TabPillIcon: TerminalTabPillIcon,
  TabBody: TerminalTabBody,
  defaultState: () => ({ ...DEFAULT_STATE }),
  hydrateState: (raw): TerminalState => {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_STATE };
    const obj = raw as Record<string, unknown>;
    return { title: typeof obj.title === 'string' ? obj.title : '' };
  },
  // 关页签 = 收起面板，不 dispose 任何 PTY —— 终端归工作区，页签走了它还在跑。
  // 这是与旧实现最要紧的一处语义差别（旧版在这里 dispose PTY）。
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
