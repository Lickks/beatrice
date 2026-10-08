// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DbStorageManagementCard } from '../DbStorageManagementCard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { size?: string }) => (opts?.size ? `${key}:${opts.size}` : key),
  }),
}));

const measureDatabaseSize = vi.fn();

beforeEach(() => {
  measureDatabaseSize.mockReset();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    localDb: { measureDatabaseSize },
  };
});
afterEach(cleanup);

describe('DbStorageManagementCard', () => {
  it('shows the measured local database size and refreshes on demand', async () => {
    measureDatabaseSize.mockResolvedValueOnce({ databaseBytes: 2048 });
    render(<DbStorageManagementCard />);
    await waitFor(() =>
      expect(screen.getByTestId('db-storage-usage').textContent).toContain(
        'settings.dbStorage.usage:',
      ),
    );

    measureDatabaseSize.mockResolvedValueOnce({ databaseBytes: null });
    fireEvent.click(screen.getByRole('button', { name: /settings\.dbStorage\.refresh/ }));
    await waitFor(() =>
      expect(screen.getByTestId('db-storage-usage').textContent).toBe('settings.dbStorage.unknown'),
    );
    expect(measureDatabaseSize).toHaveBeenCalledTimes(2);
  });

  it('keeps the last value and reports failure when measuring throws', async () => {
    measureDatabaseSize.mockRejectedValueOnce(new Error('boom'));
    render(<DbStorageManagementCard />);
    expect(await screen.findByText('settings.dbStorage.refreshFailed')).toBeTruthy();
  });
});
