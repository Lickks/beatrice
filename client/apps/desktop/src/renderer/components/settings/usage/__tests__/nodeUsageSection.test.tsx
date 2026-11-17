// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NodeUsageSection } from '../NodeUsageSection';
const state = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (s: string) => s, i18n: { language: 'en' } }),
}));
vi.mock('../nodeUsageModel', async (original) => ({
  ...(await original<typeof import('../nodeUsageModel')>()),
  nodeUsageRequest: state.rpc,
}));
vi.mock('@/components/ui/date-picker', () => ({
  DateField: ({
    ariaLabel,
    value,
    onChange,
  }: {
    ariaLabel: string;
    value: string;
    onChange: (v: string) => void;
  }) => <input aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)} />,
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
    totals: { total_tokens: 100, turns: 5 },
    daily: [{ day: '2026-11-17', total_tokens: 100, turns: 5 }],
    models: [],
    members: [
      {
        user_id: 'a',
        account_key: 'a',
        name: 'Alice',
        kind: 'human',
        current: true,
        total_tokens: 100,
        turns: 5,
        daily: [],
      },
    ],
  },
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
it('shows current quota independently of history dates and filters attention/unavailable rows', async () => {
  render(<NodeUsageSection onDenied={vi.fn()} />);
  await screen.findByText('85%');
  expect(screen.getAllByText('nodeUsage.unavailable').length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: 'nodeUsage.attention' }));
  expect(screen.queryByText('Bob')).toBeNull();
  fireEvent.change(screen.getByRole('combobox', { name: 'nodeUsage.range' }), {
    target: { value: '7' },
  });
  await waitFor(() =>
    expect(state.rpc.mock.calls.filter((c) => c[0].view === 'history')).toHaveLength(2),
  );
  expect(state.rpc.mock.calls.filter((c) => c[0].view === 'quota')).toHaveLength(1);
});
it('selects a member through the authenticated report, with no caller-supplied node scope', async () => {
  render(<NodeUsageSection onDenied={vi.fn()} />);
  await screen.findByText('85%');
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
  expect(screen.queryByText('85%')).toBeNull();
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
  fireEvent.click(await screen.findByRole('button', { name: 'Digital colleague' }));
  await screen.findByText('nodeUsage.aiQuotaHint');
  expect(screen.queryByText('85%')).toBeNull();
});
