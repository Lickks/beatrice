// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAwbUsageHistory } from '../useAwbUsageHistory';

vi.mock('@/lib/sessionService', () => ({ list: vi.fn(async () => []) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const history = (errors: unknown[] = []) => ({ result: {
  daily_by_engine_model: [{ day: '2026-11-17', engine: 'codex', model: 'gpt-x', input_tokens: 50 }],
  task_daily: [], tasks: [], errors,
} });
function setup(rpc: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('electronAPI', { awb: { get: async () => ({ configured: true }), rpc } });
  return renderHook(() => useAwbUsageHistory());
}

describe('personal usage history loading', () => {
  it('requests cross-node history, marks partial data, then clears the warning on retry', async () => {
    const rpc = vi.fn().mockResolvedValueOnce(history([{ node_id: 'old', code: 'history_unavailable' }]))
      .mockResolvedValueOnce(history());
    const { result } = setup(rpc);
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(rpc).toHaveBeenCalledWith('personal_usage_history', { days: 280 });
    expect(result.current.partial).toBe(true);
    expect(result.current.history?.days[0].tokens).toBe(50);
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.partial).toBe(false));
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('keeps the last data marked incomplete when a retry fails', async () => {
    const rpc = vi.fn().mockResolvedValueOnce(history()).mockRejectedValueOnce(new Error('offline'));
    const { result } = setup(rpc);
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.partial).toBe(true));
    expect(result.current.history?.days[0].tokens).toBe(50);
  });

  it('shows failure rather than zero usage when all nodes are unavailable', async () => {
    const { result } = setup(vi.fn().mockRejectedValue(new Error('offline')));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.history).toBeNull();
  });
});
