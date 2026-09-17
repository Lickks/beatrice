// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceTerminalPanel } from '../WorkspaceTerminalPanel';
import { _resetStore, __setBucketForTesting } from '../store';
import { __resetTerminalDockForTesting } from '../useTerminalDock';

// 终端渲染体（xterm + PTY 桥）与本用例无关，替换成可断言的标记元素 —— 这样测的是
// **面板的分组/归属逻辑**，不是 xterm 本身。
const disposeXterm = vi.fn();
vi.mock('../lib/xtermPool', async () => {
  const actual = await vi.importActual<typeof import('../lib/xtermPool')>('../lib/xtermPool');
  return { ...actual, disposeXterm: (id: string) => disposeXterm(id) };
});

vi.mock('../TerminalTabBody', () => ({
  TerminalTabBody: ({ ctx }: { ctx: { tabId: string; workdir: string } }) => (
    <div data-testid="terminal-body" data-tab={ctx.tabId} data-workdir={ctx.workdir} />
  ),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // 直接回显 key，断言时可以点名界面上出现的是哪条文案。
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

function installIpc(list: unknown = { tabs: [], activeTabId: null }) {
  const ipc = {
    list: vi.fn().mockResolvedValue(list),
    upsert: vi.fn().mockResolvedValue({ ok: true }),
    close: vi.fn().mockResolvedValue({ ok: true }),
    setActive: vi.fn().mockResolvedValue({ ok: true }),
    reorder: vi.fn().mockResolvedValue({ ok: true }),
  };
  (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = {
    localDb: { workspaceTerminalTabs: ipc },
    terminal: {
      getDock: vi.fn().mockResolvedValue('sidebar'),
      setDock: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
    },
  };
  return ipc;
}

beforeEach(() => {
  _resetStore();
  __resetTerminalDockForTesting();
  disposeXterm.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('WorkspaceTerminalPanel', () => {
  it('renders the terminals of its own workspace only', async () => {
    installIpc();
    __setBucketForTesting('awb://alpha', {
      hydrated: true,
      tabs: [
        { id: 'a1', state: null },
        { id: 'a2', state: null },
      ],
      activeTabId: 'a1',
    });
    __setBucketForTesting('awb://beta', {
      hydrated: true,
      tabs: [{ id: 'b1', state: null }],
      activeTabId: 'b1',
    });

    // 两个工作区各渲染一次，**各自**只看到自己那组。只测一个方向的话，
    // 「面板永远读同一个桶」这种坏法会漏过去。
    const { unmount } = render(
      <WorkspaceTerminalPanel workdir="awb://alpha" remoteHostId="awb" dock="sidebar" />,
    );
    const alphaBodies = await screen.findAllByTestId('terminal-body');
    expect(alphaBodies.map((el) => el.getAttribute('data-tab'))).toEqual(['a1', 'a2']);
    unmount();

    render(<WorkspaceTerminalPanel workdir="awb://beta" remoteHostId="awb" dock="sidebar" />);
    const betaBodies = await screen.findAllByTestId('terminal-body');
    expect(betaBodies.map((el) => el.getAttribute('data-tab'))).toEqual(['b1']);
  });

  it('shows the same terminals for another chat on the same workspace', async () => {
    installIpc();
    // 同一工作区、另一棵 worktree 子树（另一个对话）—— 面板必须看到同一组。
    __setBucketForTesting('awb://alpha', {
      hydrated: true,
      tabs: [{ id: 'a1', state: null }],
      activeTabId: 'a1',
    });

    render(
      <WorkspaceTerminalPanel
        workdir="awb://alpha/.cindy-worktrees/fix-login"
        remoteHostId="awb"
        dock="sidebar"
      />,
    );

    const bodies = await screen.findAllByTestId('terminal-body');
    expect(bodies.map((el) => el.getAttribute('data-tab'))).toEqual(['a1']);
  });

  it('explains itself instead of offering a dead button without a workspace', () => {
    installIpc();
    render(<WorkspaceTerminalPanel workdir="/Users/alice/local" remoteHostId={null} dock="sidebar" />);
    // 本机路径不构成工作区 —— 说明原因，而不是给个打不开的「新建终端」。
    expect(screen.getByText('rightSidebar.terminal.noWorkspace')).toBeTruthy();
    expect(screen.queryByTestId('terminal-body')).toBeNull();
  });

  it('releases PTY and xterm when the user closes one terminal', async () => {
    const ipc = installIpc();
    __setBucketForTesting('awb://alpha', {
      hydrated: true,
      tabs: [
        { id: 'a1', state: null },
        { id: 'a2', state: null },
      ],
      activeTabId: 'a1',
    });

    render(<WorkspaceTerminalPanel workdir="awb://alpha" remoteHostId="awb" dock="sidebar" />);
    await screen.findAllByTestId('terminal-body');

    // 关掉第二条：PTY 与 xterm 都要收，不能只从列表里消失。
    // 每条终端各有一个关闭按钮，按顺序取第二个（与 a2 对应）。
    await act(async () => {
      screen.getAllByLabelText('rightSidebar.terminal.closeTab')[1].click();
      await Promise.resolve();
    });

    expect(ipc.close).toHaveBeenCalledWith({ id: 'a2' });
    expect(disposeXterm).toHaveBeenCalledWith('a2');
  });

  it('keeps PTYs alive when the panel itself is dismissed', async () => {
    // 收起面板 ≠ 关终端：终端归工作区，收起来它还在跑（旧实现收起即杀终端）。
    const ipc = installIpc();
    __setBucketForTesting('awb://alpha', {
      hydrated: true,
      tabs: [{ id: 'a1', state: null }],
      activeTabId: 'a1',
    });

    render(<WorkspaceTerminalPanel workdir="awb://alpha" remoteHostId="awb" dock="sidebar" />);
    await screen.findAllByTestId('terminal-body');
    cleanup();

    expect(ipc.close).not.toHaveBeenCalled();
    expect(disposeXterm).not.toHaveBeenCalled();
  });

  it('does not add a terminal before the stored list arrives', async () => {
    // list 故意悬着不 resolve：模拟「切进一个工作区、列表还在路上」的窗口期。
    // 这段窗口里若自动补一条，真实的存量终端一到就会多出一条空的。
    const pending = new Promise(() => {});
    const ipc = installIpc();
    ipc.list.mockReturnValue(pending);

    render(<WorkspaceTerminalPanel workdir="awb://alpha" remoteHostId="awb" dock="sidebar" />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(ipc.upsert).not.toHaveBeenCalled();
  });

  it('auto-opens one terminal in a workspace that has none', async () => {
    // list 明确回「这个工作区还没有终端」—— 此时补一条才是对的：用户走到面板前
    // 就是要一个 shell，空面板没有可点的东西。
    const ipc = installIpc({ tabs: [], activeTabId: null });

    render(<WorkspaceTerminalPanel workdir="awb://alpha" remoteHostId="awb" dock="sidebar" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ipc.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceKey: 'awb://alpha', position: 0 }),
    );
  });
});
