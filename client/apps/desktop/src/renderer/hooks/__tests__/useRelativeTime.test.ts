// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useRelativeTime } from '../useRelativeTime';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useRelativeTime', () => {
  it('clears stale text when the timestamp becomes missing or unparseable', () => {
    const now = new Date(2026, 4, 20, 12, 0, 0).getTime();
    vi.spyOn(Date, 'now').mockReturnValue(now);

    const { result, rerender } = renderHook<string, { createdAt: string | undefined }>(
      ({ createdAt }) => useRelativeTime(createdAt, { hovered: false }),
      { initialProps: { createdAt: new Date(now - 5 * 60_000).toISOString() } },
    );

    expect(result.current).toBe('5 分钟前');

    rerender({ createdAt: undefined });
    expect(result.current).toBe('');

    rerender({ createdAt: 'not-a-date' });
    expect(result.current).toBe('');
  });
});
