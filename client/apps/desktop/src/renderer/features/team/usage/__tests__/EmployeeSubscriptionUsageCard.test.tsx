// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ viewer: 'u1', get: vi.fn() }));

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: state.viewer } }) }));
vi.mock('../../nav', () => ({ useTeamSpaceId: () => 's1' }));
vi.mock('../../api', async (actual) => ({
  ...(await actual<typeof import('../../api')>()),
  teamApi: { get: state.get },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

import { TeamApiError } from '../../api';
import { teamQueryClient } from '../../query/client';
import { EmployeeSubscriptionUsageCard } from '../EmployeeSubscriptionUsageCard';

const snapshot = {
  status: 'available',
  node_name: 'node-b',
  engines: {
    claude: {
      status: 'available',
      windows: [{ used_percent: 0, duration_seconds: 18000, resets_at: null }],
    },
    codex: { status: 'gateway' },
  },
};

beforeEach(() => {
  state.viewer = 'u1';
  state.get.mockReset();
  teamQueryClient.clear();
});
afterEach(cleanup);

it('shows true zero and the other engine status independently', async () => {
  state.get.mockResolvedValue(snapshot);
  render(<EmployeeSubscriptionUsageCard employeeId="emp/id" />);
  const window = await screen.findByRole('progressbar', { name: 'Claude Code · 5 hr' });
  expect(window.getAttribute('aria-valuenow')).toBe('0');
  expect(screen.getByText('nodeSubscription.resetUnknown')).toBeTruthy();
  expect(screen.getByText('nodeSubscription.gateway')).toBeTruthy();
  expect(state.get).toHaveBeenCalledWith('/team/v1/employees/emp%2Fid/subscription-usage', expect.any(AbortSignal));
});

it('clears the old node result after refresh reports migration', async () => {
  state.get.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ status: 'assignment_changed' });
  render(<EmployeeSubscriptionUsageCard employeeId="emp" />);
  await screen.findByRole('progressbar');
  fireEvent.click(screen.getByRole('button', { name: 'nodeSubscription.refresh' }));
  await screen.findByText('nodeSubscription.assignment_changed');
  expect(screen.queryByRole('progressbar')).toBeNull();
});

it('does not render the previous viewer snapshot if the account changes and access is denied', async () => {
  state.get.mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new TeamApiError('denied', 'forbidden', 403));
  const panel = render(<EmployeeSubscriptionUsageCard employeeId="emp" />);
  await screen.findByRole('progressbar');
  state.viewer = 'u2';
  panel.rerender(<EmployeeSubscriptionUsageCard employeeId="emp" />);
  expect(screen.queryByRole('progressbar')).toBeNull();
  await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
});
