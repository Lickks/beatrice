// @vitest-environment jsdom
/** 第 25 项：Beatrice 5 小时额度用完和供应商余额不足分开提示；员工额度取不到显示「未知」不显示 0。 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { teamQueryClient } from '../query/client';
import { EmployeeQuotaText, formatResetsAt, parseQuotaResetsAt } from '../employees/EmployeeQuota';
import { RunFailureNotice } from '../issues/detail/RunFailureNotice';

const ISO = '2026-10-26T15:00:00+08:00';
const WINDOW_RAW = `本档 token 额度已用完（1,000 / 1,000），15:00 重置 [quota.window_exhausted resets_at=${ISO}]`;
const PROVIDER_RAW = 'Failed to authenticate. API Error: 403 Insufficient account balance';
const EMP = { id: 'e1', name: 'Eve' };

beforeEach(() => {
  api.get.mockReset();
  teamQueryClient.clear();
});
afterEach(cleanup);

describe('run failure notice', () => {
  it('Beatrice 5-hour quota: says when it resets and never suggests switching models or topping up', () => {
    const time = formatResetsAt(parseQuotaResetsAt(WINDOW_RAW), 'en');
    expect(time).toBeTruthy();
    render(
      <MemoryRouter>
        <RunFailureNotice reason="quota.window_exhausted" raw={WINDOW_RAW} employee={EMP} canManage onRetry={() => {}} />
      </MemoryRouter>,
    );
    const card = screen.getByRole('alert');
    expect(card.textContent).toContain(`failure.quota.window_exhausted|${time}`);
    expect(card.textContent).toContain('failureHint.quota.window_exhausted');
    expect(card.textContent).not.toContain('provider_quota_limit');
    expect(card.textContent).not.toContain('fix.openSettings');
    expect(card.getAttribute('data-failure-fix')).toBe('retry');
  });

  it('Beatrice 5-hour quota without a reset time says it resets soon', () => {
    render(
      <MemoryRouter>
        <RunFailureNotice reason="quota.window_exhausted" raw="used up [quota.window_exhausted]" employee={EMP} canManage />
      </MemoryRouter>,
    );
    expect(screen.getByRole('alert').textContent).toContain('failure.quota.window_exhausted_soon');
  });

  it('provider balance keeps the switch-model / top-up advice', () => {
    render(
      <MemoryRouter>
        <RunFailureNotice reason="agent_error.provider_quota_limit" raw={PROVIDER_RAW} employee={EMP} canManage />
      </MemoryRouter>,
    );
    const card = screen.getByRole('alert');
    expect(card.textContent).toContain('failure.agent_error.provider_quota_limit');
    expect(card.textContent).toContain('failureHint.agent_error.provider_quota_limit');
    expect(card.getAttribute('data-failure-fix')).toBe('settings');
  });
});

describe('employee quota', () => {
  const show = async (result: unknown, reject = false) => {
    if (reject) api.get.mockRejectedValue(new Error('down'));
    else api.get.mockResolvedValue(result);
    render(<EmployeeQuotaText employeeId="e1" />);
    await waitFor(() => expect(document.querySelector('[data-quota-state]')).toBeTruthy());
    expect(api.get).toHaveBeenCalledWith('/team/v1/employees/e1/quota');
    return document.querySelector('[data-quota-state]') as HTMLElement;
  };

  it('unknown shows 未知, never 0', async () => {
    const el = await show({ used_pct: null, window_start: null, resets_at: null, state: 'unknown' });
    expect(el.dataset.quotaState).toBe('unknown');
    expect(el.textContent).toBe('quota.unknown');
    expect(el.textContent).not.toMatch(/\b0\b/);
  });

  it('a failed request is unknown too', async () => {
    const el = await show(null, true);
    expect(el.textContent).toBe('quota.unknown');
  });

  it('at 80% or more it is highlighted and says when it resets', async () => {
    const el = await show({ used_pct: 85.6, used: 856_000, limit: 1_000_000, window_start: '2026-10-26T10:00:00+08:00',
      resets_at: ISO, state: 'warning' });
    expect(el.dataset.quotaState).toBe('warning');
    expect(el.className).toContain('--warning-fg');
    expect(el.textContent).toBe(`quota.remaining|144.0k|1.0M · quota.used|85 · quota.resets|${formatResetsAt(ISO, 'en')}`);
  });

  it('used up shows when it resets', async () => {
    const el = await show({ used_pct: 100, used: 1200, limit: 1000, window_start: null, resets_at: ISO, state: 'exhausted' });
    expect(el.textContent).toBe(`quota.remaining|0|1.0k · quota.exhausted|${formatResetsAt(ISO, 'en')}`);
  });

  it('unlimited accounts show 不限', async () => {
    const el = await show({ used_pct: null, window_start: null, resets_at: null, state: 'ok', unlimited: true });
    expect(el.textContent).toBe('quota.unlimited');
  });
});
