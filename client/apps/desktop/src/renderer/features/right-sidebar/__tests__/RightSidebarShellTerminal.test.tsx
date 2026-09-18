// @vitest-environment jsdom
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 终端与右侧栏的接线：终端页签进 RSB 的页签行，渲染体进内容区，两者由
 * 「内容区归谁」这一个开关决定。
 *
 * 这层单独测的原因：`WorkspaceTerminalTabs` 与 `WorkspaceTerminalPanel` 各自的
 * 用例都只验证自己画对了，而这里坏起来是**接线**坏 —— 页签画在了一行却没有渲染体、
 * 或者终端占着内容区时 RSB 内容没被藏起来（用户点 Subagent 看到的还是终端）。
 */

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
}));

vi.mock('../plugins', () => ({}));

vi.mock('../lib/rsbBrowserBridge', async () => {
  const actual =
    await vi.importActual<typeof import('../lib/rsbBrowserBridge')>('../lib/rsbBrowserBridge');
  return { ...actual, eagerSpawnAndReport: vi.fn(async () => undefined) };
});

vi.mock('@/beatrice-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
}));

// 终端渲染体（xterm + PTY 桥）与本用例无关 —— 换成一个带 workdir 标记的元素，
// 用来断言"渲染体挂在了哪一个工作区上"。
vi.mock('@/features/workspace-terminal/TerminalTabBody', () => ({
  TerminalTabBody: ({ ctx }: { ctx: { tabId: string; workdir: string } }) => (
    <div data-testid="terminal-body" data-tab={ctx.tabId} data-workdir={ctx.workdir} />
  ),
}));

import { RightSidebarShell } from '../RightSidebarShell';
import { _resetStore as resetRsbStore } from '../store';
import { _resetSidebarCommandsForTests } from '../lib/sidebarCommands';
import { _resetRsbBrowserBridgeForTests } from '../lib/rsbBrowserBridge';
import { _resetPopupRouterForTests } from '../lib/popupRouter';
import { _resetNativePopupTabsForTests } from '../lib/nativePopupTabs';
import {
  _resetStore as resetTerminalStore,
  __setBucketForTesting,
} from '@/features/workspace-terminal/store';
import { __resetTerminalDockForTesting } from '@/features/workspace-terminal/useTerminalDock';

const AWB_WORKDIR = 'awb://alpha';

let terminalIpc: {
  list: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setActive: ReturnType<typeof vi.fn>;
  reorder: ReturnType<typeof vi.fn>;
};

function installElectronApi(): void {
  terminalIpc = {
    list: vi.fn(async () => ({ tabs: [], activeTabId: null })),
    upsert: vi.fn(async () => ({ ok: true })),
    close: vi.fn(async () => ({ ok: true })),
    setActive: vi.fn(async () => ({ ok: true })),
    reorder: vi.fn(async () => ({ ok: true })),
  };
  const noop = vi.fn(async () => undefined);
  const off = vi.fn(() => () => undefined);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    localDb: {
      rightSidebarTabs: {
        list: vi.fn(async () => ({ tabs: [], activeTabId: null })),
        upsert: noop,
        close: noop,
        setActive: noop,
        reorder: noop,
      },
      workspaceTerminalTabs: terminalIpc,
    },
    terminal: {
      getDock: vi.fn(async () => 'sidebar'),
      setDock: noop,
      dispose: noop,
    },
    rsbBrowserBridge: {
      setActiveSession: noop,
      release: noop,
      snapshot: vi.fn(async () => ({ ok: true, dropped: [], kept: 0, pinnedTabIds: [] })),
      onPin: off,
      onUnpin: off,
      onTabOpRequest: off,
      tabOpResult: noop,
      setForeground: noop,
      forceKill: noop,
      onResourceEvent: off,
    },
    onRsbBrowserPopup: vi.fn(() => () => undefined),
    onRsbBrowserCommand: vi.fn(() => () => undefined),
    getFullscreenState: vi.fn(async () => false),
    onFullscreenChange: vi.fn(() => () => undefined),
    appShortcuts: {
      getState: () => ({ platform: 'darwin', overrides: {} }),
      onChanged: vi.fn(() => () => undefined),
    },
    platform: 'darwin',
  };
}

function renderShell(props: Record<string, unknown> = {}): void {
  render(
    createElement(RightSidebarShell, {
      sessionId: 's1',
      workdir: AWB_WORKDIR,
      remoteHostId: 'awb',
      isMac: true,
      unifiedTopbar: true,
      ...props,
    }),
  );
}

beforeEach(() => {
  installElectronApi();
  resetRsbStore();
  resetTerminalStore();
  __resetTerminalDockForTesting();
  _resetRsbBrowserBridgeForTests();
  _resetPopupRouterForTests();
  _resetNativePopupTabsForTests();
  _resetSidebarCommandsForTests();
});

afterEach(() => {
  cleanup();
  _resetSidebarCommandsForTests();
  resetRsbStore();
  _resetRsbBrowserBridgeForTests();
  _resetPopupRouterForTests();
  _resetNativePopupTabsForTests();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('RightSidebarShell × 工作区终端', () => {
  it('shows no terminal pills when the workspace has none', async () => {
    // 没有终端的会话，页签行必须与改造前完全一样 —— 多出一段空白页签区会被当成
    // 「这里本来有个东西被我弄丢了」。
    renderShell();
    await waitFor(() => expect(screen.queryByTestId('right-sidebar-unified-topbar')).toBeTruthy());
    expect(screen.queryByTestId('workspace-terminal-tabs')).toBeNull();
  });

  it('renders terminal pills in the same row as the RSB tabs', async () => {
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    renderShell();

    const strip = await screen.findByTestId('right-sidebar-tab-strip');
    const group = await screen.findByTestId('workspace-terminal-tabs');
    // 终端页签真的在 RSB 那条横滑容器里（"同级"是结构事实，不是看起来像）。
    expect(strip.contains(group)).toBe(true);
  });

  it('adds a second terminal from the terminal group while docked in the sidebar', async () => {
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    renderShell();

    // 停靠在右栏时，宿主「+」菜单里的「终端」只是 ensureTerminal —— 有终端就切过去，
    // 开不出第二条。终端组自己的「+」才是新建入口，缺了它用户就卡在只有终端 1。
    const group = await screen.findByTestId('workspace-terminal-tabs');
    const addButton = within(group).getByRole('button', {
      name: 'rightSidebar.terminal.new',
    });
    fireEvent.click(addButton);

    await waitFor(() => expect(terminalIpc.upsert).toHaveBeenCalledTimes(1));
    const created = terminalIpc.upsert.mock.calls[0][0] as { id: string; workspaceKey: string };
    expect(created.workspaceKey).toBe(AWB_WORKDIR);
    // 新建的是**另一条**，不是把已有那条重新激活。
    expect(created.id).not.toBe('wst_1');
    // 建完立刻切过去，用户点完就看得到新终端。
    expect(terminalIpc.setActive).toHaveBeenCalledWith({ workspaceKey: AWB_WORKDIR, id: created.id });
  });

  it('keeps the RSB content visible until a terminal is actually shown', async () => {
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    renderShell();

    const body = await screen.findByTestId('terminal-body');
    // 只挂载、未激活：终端渲染体已经在（PTY 保活），但内容区仍归 RSB。
    expect(body.closest('.hidden')).not.toBeNull();
  });

  it('leaves terminal pills to the bottom bar when the dock preference is bottom', async () => {
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    // 停靠偏好是持久化的（main 侧 terminal-prefs.json）——壳子从 IPC 读到它之后，
    // 这条行上就不该再画终端页签：那一份归底部横条，同一组页签画两遍用户分不清
    // 点哪个才是"切过去"。
    (window.electronAPI.terminal.getDock as ReturnType<typeof vi.fn>).mockResolvedValue('bottom');
    renderShell({ hostsBottomDock: true });

    await waitFor(() => expect(screen.queryByTestId('workspace-terminal-tabs')).toBeNull());
  });

  it('keeps the terminal pills on the row when this host has no bottom bar', async () => {
    __setBucketForTesting(AWB_WORKDIR, {
      hydrated: true,
      tabs: [{ id: 'wst_1', state: null, createdAt: 1 }],
      activeTabId: 'wst_1',
    });
    // 独立子窗口没有底部横条：停靠偏好即使停在 bottom 也要按右栏挂，否则那个
    // 窗口里终端无处可挂，入口点了没反应。
    (window.electronAPI.terminal.getDock as ReturnType<typeof vi.fn>).mockResolvedValue('bottom');
    renderShell({ hostsBottomDock: false });

    expect(await screen.findByTestId('workspace-terminal-tabs')).toBeTruthy();
  });
});
