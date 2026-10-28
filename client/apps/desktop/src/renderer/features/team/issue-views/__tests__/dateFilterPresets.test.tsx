// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ members: [], actorName: () => '', properties: [] }),
}));

import { DateFilterMenu } from '../FilterExtras';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('日期筛选预设（照 Multica applyPreset）', () => {
  it('今天 / 最近 3 天 / 最近 7 天一点就生效，按本地日期、含今天，沿用当前选的创建 / 更新字段', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 28, 12, 0, 0));
    const onChange = vi.fn();
    render(<DateFilterMenu value={{ field: 'updated' }} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'filter.date' }));
    fireEvent.click(screen.getByRole('button', { name: 'filter.today' }));
    expect(onChange).toHaveBeenLastCalledWith({ field: 'updated', from: '2026-10-28', to: '2026-10-28' });
    fireEvent.click(screen.getByRole('button', { name: 'filter.last3Days' }));
    expect(onChange).toHaveBeenLastCalledWith({ field: 'updated', from: '2026-10-26', to: '2026-10-28' });
    fireEvent.click(screen.getByRole('button', { name: 'filter.last7Days' }));
    expect(onChange).toHaveBeenLastCalledWith({ field: 'updated', from: '2026-10-22', to: '2026-10-28' });
    // 点预设后浮层不关，接着还能点
    expect(screen.queryByRole('button', { name: 'filter.today' })).not.toBeNull();
  });
});
