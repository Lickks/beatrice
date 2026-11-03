import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rpc, readBinding, credentials, warn } = vi.hoisted(() => ({
  rpc: vi.fn(), readBinding: vi.fn(), credentials: vi.fn(), warn: vi.fn(),
}));
vi.mock('../controlPlane.js', () => ({ createAwbNodeClient: () => ({ rpc }) }));
vi.mock('../store.js', () => ({ readAwbSessionCredentials: credentials }));
vi.mock('../chatTransport.js', () => ({ readAwbSessionIdBinding: readBinding }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn }) }));

const { bindAwbUsageSession } = await import('../usageBinding.js');

describe('server usage binding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rpc.mockResolvedValue({ metered: true });
    readBinding.mockResolvedValue('sess_default');
    credentials.mockReturnValue({ token: 't' });
  });

  it.each(['11111111-2222-3333-4444-555555555555', 'thread-codex-worker'])(
    'registers engine session %s once without sending tokens', async (esid) => {
      readBinding.mockResolvedValue(`sess_${esid}`);
      await bindAwbUsageSession('desktop-worker', esid);
      await bindAwbUsageSession('desktop-worker', esid);
      expect(rpc.mock.calls).toEqual([['usage_bind', {
        session_id: `sess_${esid}`, engine_session_id: esid,
      }]]);
    },
  );

  it.each(['<pending>', 'awb:sess_placeholder', null])('ignores placeholder %s', async (esid) => {
    await bindAwbUsageSession('desktop', esid);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('does not create a session when its binding is missing', async () => {
    readBinding.mockResolvedValue(null);
    await bindAwbUsageSession('desktop-missing', 'thread-missing');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('keeps a failed binding eligible for the turn-end attempt', async () => {
    readBinding.mockResolvedValue('sess_retry');
    rpc.mockRejectedValueOnce(new Error('offline'));
    await bindAwbUsageSession('desktop-retry', 'thread-retry');
    expect(warn).toHaveBeenCalled();
    await bindAwbUsageSession('desktop-retry', 'thread-retry');
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('does not call the node without credentials', async () => {
    credentials.mockReturnValue(null);
    await bindAwbUsageSession('desktop-signed-out', 'thread-signed-out');
    expect(rpc).not.toHaveBeenCalled();
  });
});
