// @vitest-environment jsdom
// 运行详情里分支推送的结果：推上去写分支和提交，没推上去用警示色写原因，没推（非 Git / 没新提交）不显示
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k),
    i18n: { language: 'zh-CN' },
  }),
}));

import { RunPush } from '../issues/detail/ExecutionLog';
import type { TeamRun } from '../issues/types';

afterEach(cleanup);

const run = (extra: Partial<TeamRun>) => ({ id: 'r', branch_name: 'agent/e7/s-1', ...extra }) as TeamRun;

describe('RunPush', () => {
  it('shows the pushed branch, a failed push with its reason, and nothing when not pushed', () => {
    const { rerender } = render(<RunPush run={run({ push: { ok: true, sha: 'abcdef1234567' } })} />);
    expect(screen.getByTestId('run-push').textContent).toBe('push.ok:{"branch":"agent/e7/s-1","sha":"abcdef12"}');
    rerender(<RunPush run={run({ push: { ok: false, error: 'remote: denied' } })} />);
    const failed = screen.getByTestId('run-push');
    expect(failed.getAttribute('data-push')).toBe('failed');
    expect(failed.textContent).toContain('remote: denied');
    rerender(<RunPush run={run({ push: null })} />);
    expect(screen.queryByTestId('run-push')).toBeNull();
  });
});
