// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAwbSessionTokens } from '../useAwbSessionTokens';

vi.mock('../awbUsageIdentity', () => ({
  getAwbUsageGeneration: () => 0,
  isAwbUsageConfigured: () => true,
  useAwbUsageGeneration: () => 0,
}));

const rpc = vi.fn();
const fullUsage = (tokens: number) => ({ result: { total_tokens: tokens, errors: [] } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 19, 12));
  rpc.mockReset();
  vi.stubGlobal('electronAPI', { awb: { rpc } });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('useAwbSessionTokens', () => {
  it('reads the same date range as the 30-day ranking and refreshes only the current task', async () => {
    rpc.mockResolvedValueOnce(fullUsage(368_300_000)).mockResolvedValueOnce(fullUsage(953_700_000));
    const { result, unmount } = renderHook(() => useAwbSessionTokens('desktop-a'));
    await act(async () => {});
    expect(rpc).toHaveBeenCalledWith('personal_usage_task_total', {
      session_id: 'desktop-a', start_date: '2026-10-21', end_date: '2026-11-19',
    });
    expect(result.current?.tokens).toBe(368_300_000);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(result.current?.tokens).toBe(953_700_000);
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('hides partial counts and ignores a late response from the previously open task', async () => {
    let finishOld: (response: ReturnType<typeof fullUsage>) => void = () => {};
    rpc.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }))
      .mockResolvedValueOnce({ result: { total_tokens: 368_300_000, errors: [{ node_id: 'old' }] } })
      .mockResolvedValueOnce(fullUsage(953_700_000));
    const { result, rerender } = renderHook(({ id }) => useAwbSessionTokens(id), {
      initialProps: { id: 'desktop-a' },
    });
    rerender({ id: 'desktop-b' });
    await act(async () => { finishOld(fullUsage(10)); });
    expect(result.current).toMatchObject({ sessionId: 'desktop-b', failed: true, tokens: null });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(result.current).toMatchObject({ sessionId: 'desktop-b', failed: false, tokens: 953_700_000 });
  });
});
