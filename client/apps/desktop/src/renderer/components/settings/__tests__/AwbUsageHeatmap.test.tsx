// @vitest-environment jsdom
/**
 * 热力图：280 个格子共用一个 tooltip，外加一条月份轴。
 *
 * 「一个 tooltip」是性能不变量而不是风格偏好——每格包一层 <Tip> 时整页挂载
 * 实测 504ms，其中 277ms 花在这 1120 个 Radix 组件上。谁把它改回每格一个，
 * 这条测试要拦住。
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
    i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
  }),
}));

import { AwbUsageSection, monthSegments, monthLabel } from '../AwbUsageSection';

const DAYS = 280;

function dayKey(offset: number): string {
  const d = new Date();
  d.setDate(d.getDate() - offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const zero = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  total_cost_usd: 0,
};

const daily = Array.from({ length: DAYS }, (_, i) => ({
  day: dayKey(DAYS - 1 - i),
  ...zero,
  input_tokens: (i * 977) % 5000,
  turns: i % 7,
  sessions: i % 3,
}));

const payload = {
  daily,
  daily_by_model: [
    { day: dayKey(0), model: 'claude-opus-5', ...zero, total_tokens: 1234, turns: 2 },
  ],
  hourly: Array.from({ length: 24 }, (_, h) => ({
    day: `${dayKey(0)} ${String(h).padStart(2, '0')}`,
    ...zero,
    turns: 0,
    sessions: 0,
  })),
  hourly_by_model: [],
};

function mockBridge() {
  (globalThis as unknown as { window: Record<string, unknown> }).window.electronAPI = {
    awb: { get: async () => ({ configured: true }), rpc: async () => ({ result: payload }) },
  };
}

async function renderSection() {
  mockBridge();
  const view = render(<AwbUsageSection />);
  await waitFor(() => expect(screen.getByText('awbUsage.heatmap.title')).toBeTruthy());
  return view;
}

describe('用量页热力图', () => {
  it('280 个格子只挂一个 tooltip,不是每格一个', async () => {
    const { container } = await renderSection();
    const cells = container.querySelectorAll('[data-day]');
    expect(cells.length).toBe(280);
    // 未 hover 时一个 tooltip 都不该在 DOM 里
    expect(container.querySelectorAll('[role="tooltip"]').length).toBe(0);

    fireEvent.mouseOver(cells[100]);
    await waitFor(() => expect(container.querySelectorAll('[role="tooltip"]').length).toBe(1));

    // 换一格仍然只有一个,内容跟着换
    const first = container.querySelector('[role="tooltip"]')?.textContent;
    fireEvent.mouseOver(cells[200]);
    await waitFor(() => {
      const tips = container.querySelectorAll('[role="tooltip"]');
      expect(tips.length).toBe(1);
      expect(tips[0].textContent).not.toBe(first);
    });
  });

  it('鼠标移出网格后 tooltip 消失', async () => {
    const { container } = await renderSection();
    const grid = container.querySelector('[data-day]')!.parentElement!.parentElement!;
    fireEvent.mouseOver(container.querySelectorAll('[data-day]')[5]);
    await waitFor(() => expect(container.querySelectorAll('[role="tooltip"]').length).toBe(1));
    fireEvent.mouseLeave(grid);
    await waitFor(() => expect(container.querySelectorAll('[role="tooltip"]').length).toBe(0));
  });

  it('热力图下面有月份轴,覆盖 40 周跨过的每个月', async () => {
    const { container } = await renderSection();
    const labels = [...container.querySelectorAll('span')]
      .map((el) => el.textContent ?? '')
      .filter((txt) => /^\d{1,2}月$/.test(txt));
    // 40 周 ≈ 9~10 个月,每个月只出现一次
    expect(labels.length).toBeGreaterThanOrEqual(9);
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe('monthSegments', () => {
  it('按列首日所属月份归段,段长相加等于总列数', () => {
    const cols = Array.from({ length: 40 }, (_, i) => {
      const d = new Date(2026, 0, 5 + i * 7);
      return [`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`];
    });
    const segs = monthSegments(cols);
    expect(segs.reduce((sum, s) => sum + s.span, 0)).toBe(40);
    expect(segs[0].start).toBe(0);
    // 相邻段首尾相接,不重叠不留空
    segs.slice(1).forEach((s, i) => expect(s.start).toBe(segs[i].start + segs[i].span));
    // 月份不重复出现（跨年时 2026-01 和 2027-01 是不同 key）
    expect(new Set(segs.map((s) => s.key)).size).toBe(segs.length);
  });

  it('月份文案按语言给', () => {
    expect(monthLabel('2026-03', 'zh-CN')).toBe('3月');
    expect(monthLabel('2026-03', 'en-US')).toBe('Mar');
  });
});
