// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useActivitySentence } from '../detail/Timeline';
import type { ActivityEntry } from '../types';

vi.mock('../catalog', () => ({
  useIssueCatalog: () => ({ actorName: () => 'Reviewer', status: () => undefined }),
}));
vi.mock('../pickers', () => ({ useStatusLabel: () => (_status: unknown, key?: string) => key ?? '' }));

describe('run_blocked 活动文案', () => {
  it('写明是 SSH 工具关着，这次没启动', () => {
    const { result } = renderHook(() => useActivitySentence());
    const entry = {
      type: 'activity', id: 'a1', issue_id: 'i1', actor_type: 'system', actor_id: '', action: 'run_blocked',
      details: { employee_id: 'e1', reason: 'ssh_disabled' }, created_at: '2026-11-06T00:00:00Z',
    } as unknown as ActivityEntry;
    expect(result.current(entry)).toContain('SSH');
  });
});
