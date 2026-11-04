// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ employees: [], members: [], actorName: () => '', actorAvatar: () => undefined }),
}));

import { activeEmployees, AgentActivityChip } from '../detail/AgentActivityChip';
import { makeRun } from './runFixtures';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('头部「N 个数字员工工作中」', () => {
  it('没有进行中的运行时不出；已延后的不算', () => {
    const { container } = render(
      <AgentActivityChip runs={[makeRun({ status: 'completed' }), makeRun({ id: 'r2', status: 'deferred' })]} />,
    );
    expect(container.textContent).toBe('');
  });

  it('一个人写「名字 在工作」，多个人写数量，同一个人的多次运行只算一个', () => {
    render(<AgentActivityChip runs={[makeRun({ id: 'a' }), makeRun({ id: 'b', status: 'queued' })]} />);
    expect(screen.getByTestId('agent-activity-chip').getAttribute('aria-label')).toContain('agentActivity.workingOne|Eve');
    cleanup();
    render(<AgentActivityChip runs={[makeRun({ id: 'a' }), makeRun({ id: 'b', employee_id: 'e2', employee_name: 'Bob' })]} />);
    expect(screen.getByTestId('agent-activity-chip').getAttribute('aria-label')).toContain('agentActivity.workingMany|2');
  });

  it('只有排队没人在跑时写排队中；有人在跑就写工作中，在跑的排前面', () => {
    render(<AgentActivityChip runs={[makeRun({ id: 'a', status: 'queued' }), makeRun({ id: 'b', employee_id: 'e2', employee_name: 'Bob', status: 'dispatched' })]} />);
    expect(screen.getByTestId('agent-activity-chip').getAttribute('aria-label')).toContain('agentActivity.queuedMany|2');
    expect(screen.getByTestId('agent-activity-chip').getAttribute('data-working')).toBeNull();
    const people = activeEmployees([
      makeRun({ id: 'a', status: 'queued' }),
      makeRun({ id: 'b', employee_id: 'e2', employee_name: 'Bob', status: 'running' }),
    ]);
    expect(people.map((p) => [p.name, p.working])).toEqual([['Bob', true], ['Eve', false]]);
  });

  it('悬停停 0.5 秒后弹出卡片，列出每个人的状态', () => {
    vi.useFakeTimers();
    render(<AgentActivityChip runs={[makeRun({ id: 'a' }), makeRun({ id: 'b', employee_id: 'e2', employee_name: 'Bob', status: 'queued' })]} />);
    fireEvent.mouseEnter(screen.getByTestId('agent-activity-chip').parentElement!);
    act(() => void vi.advanceTimersByTime(600));
    const card = screen.getByRole('dialog');
    expect(card.querySelector('[data-activity-row="e1"]')?.textContent).toContain('agentActivity.running');
    expect(card.querySelector('[data-activity-row="e2"]')?.textContent).toContain('agentActivity.queued');
  });
});
