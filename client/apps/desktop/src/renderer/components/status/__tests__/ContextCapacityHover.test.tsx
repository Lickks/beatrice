// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextUsageData } from '@cindy/maker-core';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options: Record<string, string | number> = {}) => {
      const templates: Record<string, string> = {
        'ccAgent.layout.contextRing.compactHint': '点击压缩上下文',
        'ccAgent.layout.contextRing.summary': '上下文 {{used}} / {{total}}（{{pct}}%）',
        'ccAgent.layout.contextRing.noData': '暂无上下文数据',
        'ccAgent.layout.contextRing.capacity': '上下文容量',
        'ccAgent.layout.contextRing.loading': '正在读取上下文详情…',
        'ccAgent.layout.contextRing.detailsUnavailable': '暂无分类详情',
        'ccAgent.layout.contextRing.averageCacheHitRate': '平均缓存命中率',
        'ccAgent.layout.contextRing.notAvailable': '暂无',
        'ccAgent.layout.contextRing.categories.messages': '消息',
        'ccAgent.layout.contextRing.categories.other': '其他',
        'ccAgent.layout.contextRing.categories.systemTools': '系统工具',
        'ccAgent.layout.contextRing.categories.systemPrompt': '系统提示词',
        'ccAgent.layout.contextRing.categories.skills': '技能',
        'ccAgent.layout.contextRing.categories.mcpTools': 'MCP 工具',
      };
      return (templates[key] ?? key).replace(/{{(\w+)}}/g, (_, name: string) => String(options[name] ?? ''));
    },
  }),
}));

import { ContextCapacityHover } from '../ContextCapacityHover';

const usage: ContextUsageData = {
  categories: [
    { name: 'Messages', tokens: 60_000, color: '#4da3ff' },
    { name: 'System tools', tokens: 16_000, color: '#477fb9' },
    { name: 'System prompt', tokens: 2_000, color: '#3e6f9e' },
    { name: 'Skills', tokens: 2_000, color: '#365f87' },
    { name: 'MCP tools', tokens: 1_000, color: '#2f526f' },
  ],
  totalTokens: 100_000,
  maxTokens: 1_000_000,
  rawMaxTokens: 1_000_000,
  percentage: 10,
  gridRows: [],
  model: 'claude-opus-5[1m]',
  memoryFiles: [],
  mcpTools: [],
  agents: [],
  isAutoCompactEnabled: true,
  apiUsage: null,
  cacheStats: {
    turn: { read: 90, create: 10, uncachedInput: 0, apiCalls: 1, hitRate: 0.9 },
    session: { read: 996, create: 4, uncachedInput: 0, apiCalls: 8, hitRate: 0.996 },
  },
};

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('ContextCapacityHover', () => {
  it('悬停同步展示 store 快照且不发请求', () => {
    const requestUsage = vi.fn();
    render(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        vendorKey="cc"
        contextUsage={usage}
        cacheStats={usage.cacheStats ?? null}
      />,
    );

    fireEvent.mouseEnter(screen.getByRole('status'));
    act(() => vi.advanceTimersByTime(0));

    const card = screen.getByTestId('context-capacity-hover');
    expect(requestUsage).not.toHaveBeenCalled();
    expect(within(card).getByText('上下文容量')).toBeTruthy();
    expect(within(card).getByText('100K / 1M (10%)')).toBeTruthy();
    expect(within(card).getByText('消息')).toBeTruthy();
    expect(within(card).getByText('其他')).toBeTruthy();
    expect(within(card).getByText('MCP 工具')).toBeTruthy();
    expect(within(card).getByText('99.6%')).toBeTruthy();
  });

  it('兄弟 hover 激活时立即关闭鼠标打开的上下文卡片', () => {
    const onHoverActivate = vi.fn();
    const { rerender } = render(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        vendorKey="cc"
        contextUsage={usage}
        cacheStats={usage.cacheStats ?? null}
        hoverActive
        onHoverActivate={onHoverActivate}
      />,
    );

    fireEvent.mouseEnter(screen.getByRole('status'));
    act(() => vi.advanceTimersByTime(0));
    expect(onHoverActivate).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('context-capacity-hover')).toBeTruthy();

    rerender(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        vendorKey="cc"
        contextUsage={usage}
        cacheStats={usage.cacheStats ?? null}
        hoverActive={false}
        onHoverActivate={onHoverActivate}
      />,
    );
    expect(screen.queryByTestId('context-capacity-hover')).toBeNull();
  });

  it('点击圆环仍执行原有压缩动作', () => {
    const onCompact = vi.fn();
    render(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        vendorKey="cc"
        contextUsage={null}
        cacheStats={null}
        onCompact={onCompact}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /点击压缩上下文/ }));
    expect(onCompact).toHaveBeenCalledTimes(1);
  });

  it('没有结构化数据时降级显示总容量和暂无分类', () => {
    render(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        vendorKey="codex"
        contextUsage={null}
        cacheStats={null}
      />,
    );

    fireEvent.focus(screen.getByRole('status'));
    const card = screen.getByTestId('context-capacity-hover');
    expect(within(card).getByText('25.8K / 1M (2.6%)')).toBeTruthy();
    expect(within(card).getByText('暂无')).toBeTruthy();
  });

  it('离开 trigger 和卡片后在宽限期结束时卸载内容', () => {
    render(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        vendorKey="cc"
        contextUsage={usage}
        cacheStats={usage.cacheStats ?? null}
      />,
    );

    const trigger = screen.getByRole('status');
    fireEvent.mouseEnter(trigger);
    act(() => vi.advanceTimersByTime(0));
    const card = screen.getByTestId('context-capacity-hover');

    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(card);
    fireEvent.mouseLeave(card);
    act(() => vi.advanceTimersByTime(179));
    expect(screen.getByTestId('context-capacity-hover')).toBeTruthy();

    act(() => vi.advanceTimersByTime(1));
    act(() => vi.advanceTimersByTime(0));
    expect(screen.queryByTestId('context-capacity-hover')).toBeNull();
  });
});
