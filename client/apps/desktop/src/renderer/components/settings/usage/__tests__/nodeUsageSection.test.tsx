// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NodeUsageSection } from '../NodeUsageSection';
const state = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (s: string, options?: { dates?: string }) => (options?.dates ? s + ' ' + options.dates : s),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../nodeUsageModel', async (original) => ({
  ...(await original<typeof import('../nodeUsageModel')>()),
  nodeUsageRequest: state.rpc,
  nodeUsageDay: () => '2026-11-17',
}));
vi.mock('@/components/ui/date-picker', () => ({
  DateField: ({
    ariaLabel,
    value,
    onChange,
  }: {
    ariaLabel: string;
    value: string | null;
    onChange: (v: string) => void;
  }) => <input aria-label={ariaLabel} value={value ?? ''} onChange={(e) => onChange(e.target.value)} />,
}));
const quotas = {
  node: { id: 'node-a', name: 'Node A' },
  updated_at: '2026-11-17T12:00:00Z',
  members: [
    {
      user_id: 'a',
      name: 'Alice',
      username: 'alice',
      available: true,
      token_quota_used: 85,
      token_quota_limit: 100,
      token_quota_used_percent: 85,
      token_quota_resets_at: 2000000000,
    },
    {
      user_id: 'b',
      name: 'Bob',
      username: 'bob',
      available: false,
      token_quota_used: null,
      token_quota_limit: null,
      token_quota_resets_at: null,
    },
  ],
};
const report = {
  node: quotas.node,
  updated_at: quotas.updated_at,
  start_date: '2026-10-19',
  end_date: '2026-11-17',
  granularity: 'day',
  member_count: 2,
  current: {
    totals: { total_tokens: 110, turns: 5 },
    daily: [{ day: '2026-11-17', total_tokens: 100, turns: 5 }, { day: '2026-11-01', total_tokens: 10 }],
    models: [],
    members: [
      {
        user_id: 'a',
        account_key: 'a',
        name: 'Alice',
        kind: 'human',
        current: true,
        total_tokens: 110,
        turns: 5,
        daily: [{ day: '2026-11-17', total_tokens: 100 }, { day: '2026-11-01', total_tokens: 10 }],
      },
    ],
  },
  daily_by_engine_model: [
    { day: '2026-11-17', engine: 'codex', model: 'gpt-x', input_tokens: 100 },
    { day: '2026-11-01', engine: 'claude', model: 'sonnet', input_tokens: 10 },
  ],
  avatars: { a: 'data:image/png;base64,YXZhdGFy' },
  previous: null,
  member_history: null,
};
beforeEach(() => {
  state.rpc.mockImplementation(async (p) => (p.view === 'quota' ? quotas : report));
});
afterEach(() => {
  cleanup();
  state.rpc.mockReset();
});
it('shows the shared charts, the MinIO-backed portrait and independent quota per member', async () => {
  render(<NodeUsageSection onDenied={vi.fn()} />);
  await screen.findByText('usageHistory.daily.title');
  let alice = screen.getByRole('button', { name: 'Alice' }).closest('tr')!;
  expect(within(alice).getByText('15 / 100')).toBeTruthy();
  expect(within(alice).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('15');
  expect(alice.querySelector('img')?.getAttribute('src')).toBe(report.avatars.a);
  expect(screen.queryByText('usageHistory.byAgent.title')).toBeNull();
  expect(screen.queryByText('usageHistory.tasks.title')).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: 'usageHistory.range.date' }), {
    target: { value: '2026-11-01' },
  });
  alice = screen.getByRole('button', { name: 'Alice' }).closest('tr')!;
  expect(within(alice).getByText('10')).toBeTruthy();
  expect(within(alice).getByText('15 / 100')).toBeTruthy();
  expect(state.rpc.mock.calls.filter(c => c[0].view === 'history')).toHaveLength(1);
  expect(state.rpc.mock.calls.filter(c => c[0].view === 'quota')).toHaveLength(1);
});
it('selects a member through the authenticated report, with no caller-supplied node scope', async () => {
  render(<NodeUsageSection onDenied={vi.fn()} />);
  await screen.findByText('15%');
  fireEvent.click(screen.getAllByRole('button', { name: 'Alice' })[0]);
  await waitFor(() =>
    expect(state.rpc).toHaveBeenCalledWith(
      expect.objectContaining({ view: 'history', member_id: 'a' }),
    ),
  );
  expect(state.rpc.mock.calls.every((c) => !('node_id' in c[0]))).toBe(true);
  expect(screen.getByRole('button', { name: 'nodeUsage.back' })).toBeTruthy();
});
it('permission revocation clears node reports through the scope callback', async () => {
  state.rpc.mockRejectedValue(new Error('denied [node_usage_forbidden]'));
  const onDenied = vi.fn();
  render(<NodeUsageSection onDenied={onDenied} />);
  await waitFor(() => expect(onDenied).toHaveBeenCalled());
  expect(screen.queryByText('15%')).toBeNull();
});

it('does not assign a digital employee an independent member budget', async () => {
  const employee = {
    account_key: 'employee',
    user_id: 'employee',
    name: 'Digital colleague',
    kind: 'ai',
    current: true,
    total_tokens: 100,
    turns: 2,
    daily: [],
  };
  state.rpc.mockImplementation(async (p) =>
    p.view === 'quota'
      ? quotas
      : { ...report, current: { ...report.current, members: [employee] } },
  );
  render(<NodeUsageSection onDenied={vi.fn()} />);
  await screen.findByText('15%');
  expect(screen.queryByRole('button', { name: 'Digital colleague' })).toBeNull();
});

it('ignores earlier report data and paginates the same member list', async () => {
  const extra = Array.from({ length: 9 }, (_, i) => ({
    ...quotas.members[0],
    user_id: 'x' + i,
    name: 'Extra ' + i,
    username: 'extra' + i,
  }));
  state.rpc.mockImplementation(async (p) =>
    p.view === 'quota'
      ? { ...quotas, members: [...quotas.members, ...extra] }
      : {
          ...report,
          previous: {
            ...report.current,
            totals: { total_tokens: 50 },
            members: [
              {
                ...report.current.members[0],
                account_key: 'old',
                user_id: 'old',
                name: 'Former member',
              },
            ],
            daily: [{ day: '2026-10-18', total_tokens: 50 }],
          },
        },
  );
  render(<NodeUsageSection onDenied={vi.fn()} />);
  await screen.findByText('nodeUsage.byMember');
  expect(screen.queryByRole('columnheader', { name: /changeVsDates/ })).toBeNull();
  expect(screen.queryByText('Former member')).toBeNull();
  expect(screen.getAllByRole('table')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Extra 8' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'nodeUsage.nextPage' }));
  expect(screen.getByRole('button', { name: 'Extra 8' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Alice' })).toBeNull();
});
