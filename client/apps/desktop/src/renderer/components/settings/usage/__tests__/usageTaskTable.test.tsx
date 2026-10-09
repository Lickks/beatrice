// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsageHistoryPayload, UsageHistoryTask } from '@/hooks/useUsageHistory';
import { UsageTaskTable, buildUsageTaskRows, usageTaskCoverageStart } from '../UsageTaskTable';

const state = vi.hoisted(() => ({
  navigate: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => state.navigate,
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }));
vi.mock('@/lib/orcaSessionIdentity', () => ({
  resolveSessionRoute: async (id: string) => `/cc-agent/${id}`,
}));
afterEach(() => {
  cleanup();
  state.navigate.mockReset();
});

function task(deviceId: string, sessionId: string, title = sessionId): UsageHistoryTask {
  return {
    taskKey: `${deviceId}:${sessionId}`,
    deviceId,
    sessionId,
    title,
    model: 'gpt-5.5',
    providerId: null,
    contextTokens: 0,
    contextWindow: 0,
    lastActiveAt: 1,
  };
}

function history(
  taskDaily: UsageHistoryPayload['taskDaily'],
  tasks: UsageHistoryTask[],
): UsageHistoryPayload {
  return { todayKey: '2026-09-26', taskDaily, tasks } as UsageHistoryPayload;
}

describe('buildUsageTaskRows', () => {
  const payload = history(
    [
      { day: '2026-09-26', taskKey: 'local:a', tokens: 100 },
      { day: '2026-09-10', taskKey: 'local:a', tokens: 900 },
      { day: '2026-09-26', taskKey: 'laptop:b', tokens: 300 },
      { day: '2026-09-25', taskKey: 'local:b', tokens: 50 },
    ],
    [task('local', 'a'), task('laptop', 'b'), task('local', 'b')],
  );

  it('sums only the tokens inside the selected range and ranks by them', () => {
    expect(buildUsageTaskRows(payload, 'today').map((r) => [r.taskKey, r.tokens])).toEqual([
      ['laptop:b', 300],
      ['local:a', 100],
    ]);
    expect(buildUsageTaskRows(payload, '30d').map((r) => [r.taskKey, r.tokens])).toEqual([
      ['local:a', 1000],
      ['laptop:b', 300],
      ['local:b', 50],
    ]);
    expect(buildUsageTaskRows(payload, 'day:2026-09-25').map((r) => r.taskKey)).toEqual([
      'local:b',
    ]);
  });

  it('keeps the same session id on two devices as separate tasks', () => {
    expect(buildUsageTaskRows(payload, 'all').map((r) => r.taskKey)).toContain('local:b');
    expect(buildUsageTaskRows(payload, 'all').map((r) => r.taskKey)).toContain('laptop:b');
  });

  it('reports the coverage start only when the range reaches before the first record', () => {
    expect(usageTaskCoverageStart(payload, 'all')).toBe('2026-09-10');
    expect(usageTaskCoverageStart(payload, '30d')).toBe('2026-09-10');
    expect(usageTaskCoverageStart(payload, '7d')).toBeNull();
  });
});

describe('UsageTaskTable navigation', () => {
  it('opens tasks found on this computer and leaves server-only tasks inert', async () => {
    const rows = [
      { ...task('local', 'mine', 'Mine'), tokens: 3 },
      { ...task('server', 'sess_other', 'Elsewhere'), tokens: 1 },
    ];
    const view = render(
      <MemoryRouter>
        <UsageTaskTable rows={rows} rangeLabel="30d" />
      </MemoryRouter>,
    );
    fireEvent.click(view.getByRole('link', { name: 'Mine' }));
    await waitFor(() => expect(state.navigate).toHaveBeenLastCalledWith('/cc-agent/mine'));

    expect(view.queryByRole('link', { name: 'Elsewhere' })).toBeNull();
    fireEvent.click(view.container.querySelector('tr[data-task-key="server:sess_other"]')!);
    expect(state.navigate).toHaveBeenCalledTimes(1);
  });
});
