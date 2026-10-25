// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}${JSON.stringify(o)}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { UsagePage } from '../pages/UsagePage';
import { EmployeeUsageCard } from '../usage/EmployeeUsageCard';
import { IssueUsageSection } from '../usage/IssueUsageSection';
import { bucketize, dayKeys, RESTRICTED } from '../usage/model';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const totals = (o: Record<string, number> = {}) => ({
  cost_usd: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, total_seconds: 0,
  run_count: 0, failed_count: 0, cancelled_count: 0, issue_count: 0, ...o,
});
const today = dayKeys(1)[0];

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  api.get.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('usage model', () => {
  it('fills the window and buckets weeks', () => {
    const keys = dayKeys(14, new Date(2026, 9, 24));
    expect([keys[0], keys[13]]).toEqual(['2026-10-11', '2026-10-24']);
    const weekly = bucketize(keys, (k) => (k === '2026-10-24' ? 5 : 1), 'weekly');
    expect(weekly.map((b) => [b.key, b.value])).toEqual([['2026-10-11', 7], ['2026-10-18', 11]]);
  });
});

describe('UsagePage', () => {
  it('shows KPIs, leaderboard with the restricted row, and the errors tab', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/projects') return [{ id: 'p1', title: 'Chip' }];
      if (path.startsWith('/team/v1/spaces/s1/usage/daily')) return [{ date: today, ...totals({ cost_usd: 3.5, input_tokens: 1000, output_tokens: 500, total_seconds: 600, run_count: 4, failed_count: 1, issue_count: 2 }) }];
      if (path.startsWith('/team/v1/spaces/s1/usage/by-employee')) return [
        { employee_id: 'e1', name: 'Coder', avatar: '', archived: false, ...totals({ cost_usd: 2, run_count: 3 }) },
        { employee_id: RESTRICTED, name: '', avatar: '', archived: false, ...totals({ cost_usd: 1.5, run_count: 1, failed_count: 1 }) },
      ];
      if (path.startsWith('/team/v1/spaces/s1/usage/failures/daily')) return [
        { date: today, status: 'completed', failure_reason: '', run_count: 3 },
        { date: today, status: 'failed', failure_reason: 'agent_error.unknown', run_count: 1 },
      ];
      if (path.startsWith('/team/v1/spaces/s1/usage/failures/by-employee')) return [
        { employee_id: RESTRICTED, name: '', status: 'failed', failure_reason: 'agent_error.unknown', run_count: 1 },
      ];
      throw new Error(`unexpected ${path}`);
    });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('$3.50')).toBeTruthy();
    expect(api.get.mock.calls.some(([p]) => String(p).includes('days=30') && String(p).includes('tz='))).toBe(true);
    expect(screen.getByText('Coder')).toBeTruthy();
    expect(screen.getByText('leaderboard.restricted')).toBeTruthy();
    expect(screen.getAllByTestId('usage-bar')).toHaveLength(30);

    // 按数字员工：默认按 Tokens 降序，运行、失败分两列，失败 > 0 标红
    const board = screen.getByRole('region', { name: 'leaderboard.title' });
    expect(within(board).getByRole('columnheader', { name: /leaderboard.tokens/ }).getAttribute('aria-sort')).toBe('descending');
    fireEvent.click(within(board).getByRole('button', { name: /leaderboard.cost/ }));
    const names = () => within(board).getAllByRole('row').slice(1).map((r) => r.querySelector('td span[title]')?.textContent);
    expect(names()).toEqual(['Coder', 'leaderboard.restricted']);
    fireEvent.click(within(board).getByRole('button', { name: /leaderboard.cost/ }));
    expect(names()).toEqual(['leaderboard.restricted', 'Coder']);

    // 趋势默认看 Tokens（照 Multica）；悬停柱子即时出浮层
    expect(screen.getByRole('radio', { name: 'trend.tokens' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.pointerEnter(screen.getAllByTestId('usage-bar')[29]);
    expect(screen.getByTestId('usage-bar-tooltip').textContent).toContain(today);
    fireEvent.click(screen.getByRole('radio', { name: 'trend.cost' }));
    expect(screen.getByTestId('usage-bar-tooltip').textContent).toContain('$3.50');

    fireEvent.keyDown(screen.getByRole('combobox', { name: 'page.project' }), { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Chip' }));
    await waitFor(() => expect(api.get.mock.calls.some(([p]) => String(p).includes('project_id=p1'))).toBe(true));

    fireEvent.click(screen.getByRole('tab', { name: 'tabs.errors' }));
    const reasons = await screen.findByRole('region', { name: 'errors.byReason' });
    expect(within(reasons).getByText('reasons.agent_error_unknown{"defaultValue":"agent_error.unknown"}')).toBeTruthy();
    expect(screen.getByText('25.0%')).toBeTruthy();
  });
});

describe('UsagePage unpriced', () => {
  it('says the cost is not priced and defaults the trend to tokens', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/team/v1/spaces/s1/usage/daily')) return [{ date: today, ...totals({ input_tokens: 2000, run_count: 1 }) }];
      return [];
    });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('kpi.unpriced')).toBeTruthy();
    expect(screen.getByText('kpi.unpricedHint')).toBeTruthy();
    expect(screen.queryByText('$0.00')).toBeNull();
    expect(screen.getByRole('radio', { name: 'trend.tokens' }).getAttribute('aria-checked')).toBe('true');
  });
});

describe('IssueUsageSection', () => {
  it('shows the total and each run with a running sum', async () => {
    api.get.mockResolvedValue({
      issue_id: 'i1',
      totals: { ...totals({ cost_usd: 0.75, run_count: 2, input_tokens: 200 }), all_run_count: 3 },
      runs: [
        { id: 'r1', employee_name: 'Coder', status: 'completed', cost_usd: 0.5, input_tokens: 100, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, duration_seconds: 30, completed_at: '2026-10-01T00:00:00Z' },
        { id: 'r2', employee_name: 'Coder', status: 'failed', cost_usd: 0.25, input_tokens: 100, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, duration_seconds: 90, completed_at: '2026-10-01T00:00:00Z' },
        { id: 'r3', employee_name: 'Coder', status: 'running', cost_usd: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, duration_seconds: 0, completed_at: null },
      ],
      unpriced_models: [],
    });
    render(<IssueUsageSection issueId="i1" />);
    expect(await screen.findByText('$0.75')).toBeTruthy();
    expect(screen.getByText('$0.75').getAttribute('title')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /issue.title/ }));
    const list = screen.getByRole('list', { name: 'issue.runs' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(list.textContent).toContain('issue.cumulative{"cost":"$0.75"}');
    expect(list.textContent).toContain('issue.inFlight{"count":1}');
  });
});

describe('IssueUsageSection unpriced models', () => {
  it('says which models have no price on file in the cost tooltip', async () => {
    api.get.mockResolvedValue({
      issue_id: 'i1',
      totals: { ...totals({ run_count: 1, input_tokens: 500 }), all_run_count: 1 },
      runs: [
        { id: 'r1', employee_name: 'Coder', status: 'completed', cost_usd: 0, input_tokens: 500, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, duration_seconds: 30, completed_at: '2026-10-01T00:00:00Z' },
      ],
      unpriced_models: ['gw-a', 'gw-b'],
    });
    render(<IssueUsageSection issueId="i1" />);
    const cost = await screen.findByText('$0.00');
    expect(cost.getAttribute('title')).toBe('issue.unpriced{"models":"gw-a, gw-b"}');
  });
});

describe('EmployeeUsageCard', () => {
  it('loads the selected range', async () => {
    api.get.mockResolvedValue({ employee_id: 'e1', days: 30, totals: totals({ cost_usd: 12, run_count: 5, failed_count: 2 }), daily: [] });
    render(<EmployeeUsageCard employeeId="e1" />);
    expect(await screen.findByText('$12')).toBeTruthy();
    expect(String(api.get.mock.calls[0][0])).toContain('/team/v1/employees/e1/usage?days=30');
  });
});
