// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// react-i18next 走 key 透传（仓库同款）。
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// xterm 面板与 PTY 动作都不属于本用例的关注面：这里只验证「✕ 收起的是面板、
// 不碰终端」。
vi.mock('../WorkspaceTerminalPanel', () => ({ WorkspaceTerminalPanel: () => null }));
const { closeTerminalAndDispose } = vi.hoisted(() => ({ closeTerminalAndDispose: vi.fn() }));
vi.mock('../actions', () => ({
  useWorkspaceTerminalBucket: () => ({
    workspaceKey: 'ws1',
    bucket: {
      hydrated: true,
      tabs: [{ id: 't1', createdAt: 0, state: null }],
      activeTabId: 't1',
    },
  }),
  activateTerminal: vi.fn(),
  closeTerminalAndDispose,
  createTerminal: vi.fn(),
}));

import { TerminalDockHost } from '../TerminalDockHost';
import { __resetTerminalDockForTesting, showTerminal } from '../useTerminalDock';

afterEach(() => {
  cleanup();
  __resetTerminalDockForTesting();
});

describe('TerminalDockHost 底部横条的收起按钮（ZCode 同款）', () => {
  it('横条最右端有「✕」，点击收起面板', () => {
    showTerminal(); // dock 缺省就是 bottom，先展开横条
    render(<TerminalDockHost workdir="D:/w" remoteHostId={null} />);
    expect(screen.getByTestId('terminal-dock-tabs')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('rightSidebar.terminal.hidePanel'));
    // open=false 时整个宿主不渲染：横条与内容区一起消失。
    expect(screen.queryByTestId('terminal-dock-tabs')).toBeNull();
  });

  it('收起不关终端（不触发 PTY 关闭）', () => {
    showTerminal();
    render(<TerminalDockHost workdir="D:/w" remoteHostId={null} />);
    fireEvent.click(screen.getByLabelText('rightSidebar.terminal.hidePanel'));
    expect(closeTerminalAndDispose).not.toHaveBeenCalled();
  });
});
