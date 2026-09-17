// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TerminalTabsDropdown } from '../TerminalTabsDropdown';
import type { WorkspaceTerminalBucket } from '../store';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

const NOW = 1_700_000_000_000;

function bucket(): WorkspaceTerminalBucket {
  return {
    hydrated: true,
    tabs: [
      // 一条"刚刚"，一条一小时前 —— 相对时间要真的按打开时刻分档。
      { id: 'a1', state: null, createdAt: NOW - 10_000 },
      { id: 'a2', state: null, createdAt: NOW - 90 * 60_000 },
    ],
    activeTabId: 'a1',
  };
}

function openDropdown(overrides: Partial<React.ComponentProps<typeof TerminalTabsDropdown>> = {}) {
  const onActivate = vi.fn();
  const onClose = vi.fn();
  render(
    <TerminalTabsDropdown
      bucket={bucket()}
      activeTabId="a1"
      onActivate={onActivate}
      onClose={onClose}
      {...overrides}
    />,
  );
  const trigger = screen.getByLabelText('rightSidebar.terminal.tabOverview');
  // jsdom 的 getBoundingClientRect 一律返回 0×0，而浮层按锚点 rect 定位、测得
  // 零尺寸就直接自关（真实环境里那是"锚点已从布局中消失"的信号）。给个假 rect
  // 让它按正常路径展开 —— 与 TabBar 测 AddTabDropdown 的做法一致。
  vi.spyOn(trigger.parentElement as HTMLElement, 'getBoundingClientRect').mockReturnValue({
    x: 20,
    y: 20,
    top: 20,
    right: 44,
    bottom: 44,
    left: 20,
    width: 24,
    height: 24,
    toJSON: () => ({}),
  });
  fireEvent.click(trigger);
  return { onActivate, onClose };
}

afterEach(() => cleanup());

describe('TerminalTabsDropdown', () => {
  it('lists every open terminal with its opened-ago time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      openDropdown();
      const dialog = screen.getByTestId('terminal-tabs-dropdown');
      expect(dialog.textContent).toContain('rightSidebar.terminal.openTabs');
      expect(dialog.textContent).toContain('rightSidebar.terminal.tabOrdinal:{"n":1}');
      expect(dialog.textContent).toContain('rightSidebar.terminal.tabOrdinal:{"n":2}');
      // 两行分别是"刚刚"和"1 小时前"。
      expect(dialog.textContent).toContain('rightSidebar.terminal.openedJustNow');
      expect(dialog.textContent).toContain(
        'rightSidebar.terminal.openedHoursAgo:{"count":1}',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('activates by id and closes itself', () => {
    const { onActivate } = openDropdown();
    fireEvent.click(screen.getByText('rightSidebar.terminal.tabOrdinal:{"n":2}'));
    expect(onActivate).toHaveBeenCalledWith('a2');
    // 选完就关 —— 留着会挡住刚切过去的那条终端。
    expect(screen.queryByTestId('terminal-tabs-dropdown')).toBeNull();
  });

  it('closes a terminal straight from the list without switching to it', () => {
    const { onActivate, onClose } = openDropdown();
    const closeButtons = screen.getAllByLabelText('rightSidebar.terminal.closeTab');
    fireEvent.click(closeButtons[1]);

    expect(onClose).toHaveBeenCalledWith('a2');
    // 关一条不该顺手把用户切过去 —— 那会让"关掉"看起来像"打开"。
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('filters the list by the search box', () => {
    openDropdown();
    const input = screen.getByPlaceholderText('rightSidebar.terminal.searchPlaceholder');
    // 「终端 2」里含 2 —— 搜 "n\":2" 把另一条滤掉。
    fireEvent.change(input, { target: { value: '2' } });
    const dialog = screen.getByTestId('terminal-tabs-dropdown');
    expect(dialog.textContent).toContain('tabOrdinal:{"n":2}');
    expect(dialog.textContent).not.toContain('tabOrdinal:{"n":1}');
  });

  it('says so when the search matches nothing', () => {
    openDropdown();
    fireEvent.change(screen.getByPlaceholderText('rightSidebar.terminal.searchPlaceholder'), {
      target: { value: 'zzz' },
    });
    expect(screen.getByTestId('terminal-tabs-dropdown').textContent).toContain(
      'rightSidebar.terminal.noTabsFound',
    );
  });

  it('closes on outside click and on Escape', () => {
    openDropdown();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('terminal-tabs-dropdown')).toBeNull();

    fireEvent.click(screen.getByLabelText('rightSidebar.terminal.tabOverview'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('terminal-tabs-dropdown')).toBeNull();
  });
});
