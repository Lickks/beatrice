// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceTerminalTabs } from '../WorkspaceTerminalTabs';
import type { WorkspaceTerminalBucket } from '../store';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

// 下拉与停靠按钮各有自己的用例；这里只关心**页签**，把它们摊平成可断言的占位。
vi.mock('../TerminalTabsDropdown', () => ({
  TerminalTabsDropdown: () => <div data-testid="tabs-dropdown" />,
}));
vi.mock('../TerminalDockToggle', () => ({
  TerminalDockToggle: ({ dock }: { dock: string }) => (
    <div data-testid="dock-toggle" data-dock={dock} />
  ),
}));

function bucket(tabs: Array<{ id: string; exited?: unknown }>, activeTabId: string | null) {
  return {
    hydrated: true,
    tabs: tabs.map((t) => ({
      id: t.id,
      state: t.exited === undefined ? null : { exited: t.exited },
      createdAt: 1,
    })),
    activeTabId,
  } satisfies WorkspaceTerminalBucket;
}

function renderTabs(
  b: WorkspaceTerminalBucket,
  overrides: Partial<React.ComponentProps<typeof WorkspaceTerminalTabs>> = {},
) {
  const onActivate = vi.fn();
  const onClose = vi.fn();
  const onAdd = vi.fn();
  render(
    <WorkspaceTerminalTabs
      bucket={b}
      pillVariant="flush"
      onActivate={onActivate}
      onClose={onClose}
      onAdd={onAdd}
      dock="sidebar"
      onDockChange={vi.fn()}
      {...overrides}
    />,
  );
  return { onActivate, onClose, onAdd };
}

afterEach(() => {
  cleanup();
});

describe('WorkspaceTerminalTabs', () => {
  it('numbers the tabs by position and activates the clicked one by id', () => {
    const { onActivate } = renderTabs(
      bucket([{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }], 'a1'),
    );

    // 标题按位置编号 —— 关掉中间一条后后面的会顺次前移。
    const labels = screen
      .getAllByRole('button')
      .map((b) => b.textContent)
      .filter((t): t is string => Boolean(t?.startsWith('rightSidebar.terminal.tabOrdinal')));
    expect(labels).toHaveLength(3);

    // 点第三条 → 回调带的是它的 id，不是序号。按序号路由会在重排后点错终端。
    const third = screen.getByTitle('rightSidebar.terminal.tabOrdinal:{"n":3}');
    third.click();
    expect(onActivate).toHaveBeenCalledWith('a3');
  });

  it('closes by id, not by position', () => {
    const { onClose } = renderTabs(bucket([{ id: 'a1' }, { id: 'a2' }], 'a1'));

    const closeButtons = screen.getAllByLabelText('rightSidebar.terminal.closeTab');
    closeButtons[1].click();
    expect(onClose).toHaveBeenCalledWith('a2');
  });

  it('renders nothing at all for a workspace with no terminals', () => {
    // 空的一组不该在别人的页签行里占出一段空白 —— 没有终端的会话，顶条必须与
    // 改造前完全一样（否则每个对话都会多出一截空位）。
    renderTabs(bucket([], null));
    expect(screen.queryByTestId('tabs-dropdown')).toBeNull();
    expect(screen.queryByTestId('dock-toggle')).toBeNull();
  });

  it('renders nothing before the list has loaded', () => {
    renderTabs({ hydrated: false, tabs: [], activeTabId: null });
    expect(screen.queryByTestId('tabs-dropdown')).toBeNull();
  });

  it('marks the group inactive while another tab owns the content area', () => {
    // 右栏里终端页签和 RSB 页签并排。内容区归 RSB 时终端组不该高亮 ——
    // 两处同时高亮会让用户以为有两个选中项。
    render(
      <WorkspaceTerminalTabs
        bucket={bucket([{ id: 'a1' }], 'a1')}
        pillVariant="flush"
        groupActive={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onAdd={vi.fn()}
        dock="sidebar"
        onDockChange={vi.fn()}
      />,
    );
    const pill = document.querySelector('[data-testid="workspace-terminal-tabs"] > div');
    // 未激活 pill 用 text-secondary；激活态是 text-primary + 左边框。
    expect(pill?.className).toContain('text-[var(--text-secondary)]');
    expect(pill?.className).not.toContain('border-l');
  });

  it('keeps the active tab highlighted when the group owns the content area', () => {
    renderTabs(bucket([{ id: 'a1' }], 'a1'), { groupActive: true });
    const pill = document.querySelector('[data-testid="workspace-terminal-tabs"] > div');
    expect(pill?.className).toContain('text-[var(--text-primary)]');
    expect(pill?.className).toContain('border-l');
  });

  it('shows an exit-code badge only for terminals that exited', () => {
    renderTabs(
      bucket([{ id: 'a1' }, { id: 'a2', exited: { code: 3, signal: null } }], 'a1'),
    );
    const badges = screen.getAllByTestId('terminal-exited-badge');
    // 成功退出的终端会被自动关掉，走不到这里；留下的只能是失败的那条。
    expect(badges).toHaveLength(1);
    expect(badges[0].textContent).toBe('rightSidebar.terminal.exitedBadge:{"code":3}');
  });

  it('labels a reclaimed terminal as reclaimed rather than with an exit code', () => {
    renderTabs(bucket([{ id: 'a1', exited: { code: null, signal: null, reason: 'capacity' } }], 'a1'));
    // 平台按上限回收不是"你的命令挂了"，报退出码会让用户去查自己的命令。
    expect(screen.getByTestId('terminal-exited-badge').textContent).toBe(
      'rightSidebar.terminal.exitedBadgeCapacity',
    );
  });

  it('shrinks the tabs as they multiply', () => {
    const pillWidth = (b: WorkspaceTerminalBucket) => {
      render(
        <WorkspaceTerminalTabs
          bucket={b}
          pillVariant="flush"
          onActivate={vi.fn()}
          onClose={vi.fn()}
          onAdd={vi.fn()}
          dock="sidebar"
          onDockChange={vi.fn()}
        />,
      );
      const pill = document.querySelector<HTMLElement>(
        '[data-testid="workspace-terminal-tabs"] > div',
      )!;
      cleanup();
      return parseInt(pill.style.width, 10);
    };

    // 条数变多 → 单条变窄（对齐 ZCode：页签多了自动变小，而不是一直横着排）。
    const two = pillWidth(bucket([{ id: 'a1' }, { id: 'a2' }], 'a1'));
    const eight = pillWidth(
      bucket(
        Array.from({ length: 8 }, (_, i) => ({ id: `t${i}` })),
        't0',
      ),
    );
    expect(eight).toBeLessThan(two);

    // 但不会一路缩到看不见：只验「多的比少的窄」的话，缩到 20px 也满足那条，
    // 而页签会变成一块看不出是哪一条的色块（L4 实测 68px 时标题只剩 7px 宽）。
    // 到底之后由外层横滑接管，这是判据里明确的取舍。
    const many = pillWidth(
      bucket(
        Array.from({ length: 20 }, (_, i) => ({ id: `t${i}` })),
        't0',
      ),
    );
    expect(many).toBeGreaterThanOrEqual(100);
  });
});
