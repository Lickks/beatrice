import { afterEach, expect, it, vi } from 'vitest';

const { requestJson, warn } = vi.hoisted(() => ({ requestJson: vi.fn(), warn: vi.fn() }));

vi.mock('electron', () => ({
  app: { getPath: () => 'beatrice-test' },
  ipcMain: {},
}));
vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'desktop' }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn }) }));
vi.mock('../../localDb/ipc/sessions.js', () => ({ getSessionRowSnapshot: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../controlPlane.js', () => ({
  captureAwbAccount: () => () => {},
  createAwbPersonalControlClient: () => ({ requestJson }),
}));
vi.mock('../nodeScope.js', () => ({ scopedEmployeeTicket: () => false }));

import { setSoloImTurnHandler, startSoloImWorker, stopSoloImWorker } from '../soloIm.js';

afterEach(() => {
  stopSoloImWorker();
  vi.clearAllMocks();
});

it('polls for queued messages even if replaying history cannot update a local message', async () => {
  const sync = vi.fn().mockRejectedValue(new Error('UNIQUE constraint failed: messages_fts_rows.message_id'));
  setSoloImTurnHandler({ busy: () => false, sync, run: vi.fn() });
  requestJson.mockImplementation(async (path: string) => ({
    result: path.includes('after_time=') ? [{ id: 'old-delivery', sync_at: 10 }] : [],
  }));

  startSoloImWorker();

  await vi.waitFor(() => expect(requestJson).toHaveBeenCalledWith(
    '/team/v1/me/im/poll', expect.objectContaining({ method: 'POST' }),
  ));
  expect(sync).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith('Solo IM history sync failed', {
    error: 'Error: UNIQUE constraint failed: messages_fts_rows.message_id',
  });
});
