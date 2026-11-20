// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TrayPanel } from '../TrayPanel';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: {} }) }));
vi.mock('@/hooks/useAwbClaudeSubscriptionUsage', () => ({
  useAwbClaudeSubscriptionUsage: () => ({
    snapshot: { fiveHour: { utilization: 25 }, scoped: [] }, refresh,
  }),
}));
vi.mock('@/hooks/useAwbPersonalQuota', () => ({
  useAwbPersonalQuota: () => ({ limit: 100, used: 32, utilization: 32 }), retryAwbPersonalQuota: refresh,
}));
vi.mock('@/hooks/useAwbRemoteCatalog', () => ({ useAwbRemoteCatalog: () => ({ authMode: 'claude_subscription' }) }));
vi.mock('@/hooks/useAccountUsage', () => ({
  useAccountUsage: () => ({ primary: { usedPercent: 10, windowMinutes: 300 } }), requestCodexAccountRefresh: refresh,
}));
vi.mock('@/hooks/useAwbUsageHistory', () => ({
  localDayKey: () => '2026-11-20',
  useAwbUsageHistory: () => ({ history: { days: [], totals: { todayTokens: 30, last30DaysTokens: 900 } }, retry: refresh }),
  useAwbUsageTaskRanking: () => ({ rows: [], retry: refresh }),
}));
vi.mock('@/lib/orcaSessionIdentity', () => ({ resolveSessionRoute: vi.fn() }));
vi.mock('../trayActivity', () => {
  const makeActivity = (title: string) => ({
    unread: { rows: [{ id: title, title, open: vi.fn() }], loading: false, failed: false },
    running: { rows: [], loading: false, failed: false },
    refresh,
  });
  return {
    useSoloTrayActivity: () => makeActivity('solo task'),
    useTeamTrayActivity: (spaceId: string) => makeActivity(`team task ${spaceId}`),
  };
});

afterEach(() => localStorage.removeItem('beatrice.windowsTray.hiddenQuotaSources'));

describe('Windows tray contents', () => {
  it('shows personal, Claude and Codex quotas and opens personal usage history', () => {
    const open = vi.fn();
    const view = render(<TrayPanel spaceId={null} open={open} />);
    expect(screen.getByRole('meter', { name: 'trayPanel.mine' }).getAttribute('aria-valuenow')).toBe('68');
    expect(screen.getByRole('meter', { name: 'Claude Code' }).getAttribute('aria-valuenow')).toBe('75');
    expect(screen.getByRole('meter', { name: 'Codex' }).getAttribute('aria-valuenow')).toBe('90');
    expect(screen.getByRole('button', { name: 'solo task' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /trayPanel.expand/ }));
    expect(open).toHaveBeenCalledWith('/settings?tab=usage');
    view.unmount();
  });

  it('shows Team tasks in Team mode and switches tabs', () => {
    const view = render(<TrayPanel spaceId="demo" open={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'team task demo' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.running' }));
    expect(screen.getByText('trayPanel.noRunning')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.today' }));
    expect(screen.getByText('30', { exact: false, selector: '.beatrice-tray-today' })).toBeTruthy();
    view.unmount();
  });

  it('keeps settings in the tray and remembers hidden sources when reopened', () => {
    const open = vi.fn();
    const view = render(<TrayPanel spaceId={null} open={open} />);
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.settings' }));
    expect(screen.getByRole('heading', { name: 'trayPanel.traySettings' })).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'Claude Code' }));
    fireEvent.click(screen.getByRole('button', { name: 'trayPanel.back' }));
    expect(screen.queryByRole('meter', { name: 'Claude Code' })).toBeNull();
    expect(open).not.toHaveBeenCalled();
    view.unmount();

    const next = render(<TrayPanel spaceId="demo" open={open} />);
    expect(screen.queryByRole('meter', { name: 'Claude Code' })).toBeNull();
    expect(screen.getByRole('meter', { name: 'Codex' })).toBeTruthy();
    next.unmount();
  });
});
