// @vitest-environment jsdom
/**
 * 模型用量环形图：分隔描边口径、hover 浮层跟随主题、「其他」列出成员模型。
 *
 * 描边那条是视觉回归的根因——viewBox 半边长 60 而环图显示 224/256px，不写
 * non-scaling-stroke 时 strokeWidth 会再被放大近 2 倍，缝宽随断点漂；且描边只该
 * 出现在多片之间，只有一片时它会把 359.9 度的切口撑成可见缝。
 * 谁把 vectorEffect 摘掉、或给单片也加上描边，这两条测试要拦住。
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

import { AwbUsageSection } from '../AwbUsageSection';

const DAILY_DAYS = 280;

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

/** MODEL_SLOTS=5 → 只保留前 4 个，其余都并进「其他」。 */
function payloadWithModels(count: number) {
  const today = dayKey(0);
  const models = Array.from({ length: count }, (_, i) => ({
    // 第 5 个带网关路由后缀，验证分组时会被剥掉、不拆成两行。
    model: i === 4 ? `model-${i + 1}[1m]` : `model-${i + 1}`,
    ...zero,
    total_tokens: (count - i) * 1000,
    turns: 1,
  }));
  return {
    daily: Array.from({ length: DAILY_DAYS }, (_, i) => ({
      day: dayKey(DAILY_DAYS - 1 - i),
      ...zero,
      input_tokens: (i * 977) % 5000,
      turns: i % 7,
      sessions: i % 3,
    })),
    // 全部挂在今天，range 默认「当天」时才会落进 windowed 里。
    daily_by_model: models.map((m) => ({ ...m, day: today })),
    hourly: Array.from({ length: 24 }, (_, h) => ({
      day: `${today} ${String(h).padStart(2, '0')}`,
      ...zero,
      turns: 0,
      sessions: 0,
    })),
    hourly_by_model: [],
  };
}

async function renderSection(count: number) {
  const payload = payloadWithModels(count);
  (globalThis as unknown as { window: Record<string, unknown> }).window.electronAPI = {
    awb: { get: async () => ({ configured: true }), rpc: async () => ({ result: payload }) },
  };
  const view = render(<AwbUsageSection />);
  await waitFor(() => expect(screen.getByText('awbUsage.models.title')).toBeTruthy());
  return view;
}

/** 环上的扇区：多片是 <path>，只有一片时是闭合的 <circle>。 */
function donutSectors(container: HTMLElement): SVGElement[] {
  const svg = container.querySelector('svg[viewBox="0 0 120 120"]');
  if (!svg) throw new Error('donut svg not found');
  return [...svg.querySelectorAll('path, circle')] as unknown as SVGElement[];
}

function otherSector(container: HTMLElement): SVGElement {
  const hit = donutSectors(container).find((p) => p.getAttribute('fill') === '#6B7280');
  if (!hit) throw new Error('「其他」扇区不存在');
  return hit;
}

/** 浮层文本。必须按元素取，不能用整页 textContent——图例里 `model-1` 和 `1.2万`
 * 会拼成 `model-11.2万`，子串断言会假命中。 */
function tipText(container: HTMLElement): string {
  return container.querySelector('[data-testid="usage-model-tip"]')?.textContent ?? '';
}

describe('模型用量环形图', () => {
  it('多个模型时分隔描边是定宽 2px，不随 viewBox 缩放', async () => {
    const { container } = await renderSection(8);
    const sectors = donutSectors(container);
    expect(sectors.length).toBe(5); // 4 个独立模型 + 1 片「其他」
    for (const p of sectors) {
      expect(p.getAttribute('vector-effect')).toBe('non-scaling-stroke');
      expect(p.getAttribute('stroke-width')).toBe('2');
    }
  });

  it('只有一个模型时用闭合 <circle> 画整圈，不留 359.9 度的切口', async () => {
    const { container } = await renderSection(1);
    const sectors = donutSectors(container);
    expect(sectors.length).toBe(1); // 单模型、无「其他」
    const ring = sectors[0];
    // 弧线画不满整圈（起终点重合会整段不渲染），单片必须走闭合圆
    expect(ring.tagName.toLowerCase()).toBe('circle');
    expect(ring.getAttribute('fill')).toBe('none');
    // 环宽 = 外半径 − 内半径，且不写 non-scaling-stroke（该随 viewBox 缩放）
    expect(Number(ring.getAttribute('r'))).toBeCloseTo((60 * 0.56 + 60 * 0.86) / 2, 6);
    expect(Number(ring.getAttribute('stroke-width'))).toBeCloseTo(60 * (0.86 - 0.56), 6);
    expect(ring.getAttribute('vector-effect')).toBeNull();
    // 描边色是这一片自己的颜色，不是用来分隔的分隔线色
    expect(ring.getAttribute('stroke')).toBe('#4C8DFF');
  });

  it('hover「其他」时列出被合并的具体模型和 tokens', async () => {
    const { container } = await renderSection(8);
    // 未 hover：没有浮层
    expect(tipText(container)).toBe('');

    fireEvent.mouseEnter(otherSector(container));
    await waitFor(() => expect(tipText(container)).toContain('model-5'));

    const text = tipText(container);
    // 4 个成员全部列出（不超过 OTHER_MEMBER_ROWS=6，不出计数行）
    for (const name of ['model-5', 'model-6', 'model-7', 'model-8']) {
      expect(text).toContain(name);
    }
    expect(text).not.toContain('awbUsage.models.otherMore');
    // 网关后缀在分组时已剥掉，浮层里也不该带出来
    expect(text).not.toContain('[1m]');
    expect(text).toContain('4000'); // model-5 的 tokens
  });

  it('hover 普通模型时不列成员行', async () => {
    const { container } = await renderSection(8);
    fireEvent.mouseEnter(donutSectors(container)[0]);
    await waitFor(() => expect(tipText(container)).toContain('model-1'));
    // 只有顶部那行模型名，没有成员明细，也没有计数行
    expect(tipText(container)).not.toContain('model-5');
    expect(tipText(container)).not.toContain('awbUsage.models.otherMore');
  });

  it('成员超过上限时收成「另有 N 个模型」', async () => {
    const { container } = await renderSection(12);
    fireEvent.mouseEnter(otherSector(container));
    await waitFor(() => expect(tipText(container)).toContain('model-5'));
    // 12 个模型 → 保留 4 个，其他 8 个；最多列 6 个，剩 2 个收成计数
    const text = tipText(container);
    expect(text).toContain('model-10');
    expect(text).not.toContain('model-11');
    expect(text).toContain('awbUsage.models.otherMore:{"count":2}');
  });
});
