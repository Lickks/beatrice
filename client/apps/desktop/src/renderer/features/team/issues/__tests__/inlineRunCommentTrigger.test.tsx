// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post: vi.fn(async () => ({})), get: vi.fn(async () => []), del: vi.fn(), patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    actorAvatar: () => undefined, spaceId: 's1', statuses: [], labels: [], properties: [],
    members: [{ user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' }],
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    squads: [], projects: [], loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {}, status: () => undefined, actorName: () => 'Alice',
  }),
}));

import { teamQueryClient } from '../../query/client';
import { Timeline } from '../detail/Timeline';
import type { TeamComment, TeamIssue, TimelineEntry } from '../types';
import { makeRun } from './runFixtures';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

function comment(over: Partial<TeamComment>): TimelineEntry {
  const base: TeamComment = {
    id: 'c', issue_id: 'i1', space_id: 's1', author_type: 'member', author_id: 'u1', content: 'hello', type: 'comment',
    parent_id: null, thread_root_id: 'c', resolved_at: null, resolved_by_type: null, resolved_by_id: null, conclusion_comment_id: null,
    source_run_id: null, revision: 1, deleted_at: null, created_at: '2026-10-24T10:00:00Z', updated_at: '2026-10-24T10:00:00Z',
    reactions: [], attachments: [], ...over,
  };
  return { ...base, type: 'comment', comment_type: base.type } as TimelineEntry;
}

afterEach(() => {
  cleanup();
  teamQueryClient.clear();
});

describe('评论 @ 员工叫起的运行块', () => {
  const entries = [comment({ id: 'root', thread_root_id: 'root' }), comment({ id: 'reply', thread_root_id: 'root', parent_id: 'root', created_at: '2026-10-24T10:01:00Z' })];
  const running = makeRun({ id: 'r1', status: 'running', trigger_comment_id: 'reply', started_at: '2026-10-24T10:01:01Z' });
  const stopped = makeRun({
    ...running, status: 'cancelled', failure_reason: 'cancelled', cancelled_by_type: 'member',
    completed_at: '2026-10-24T10:02:00Z',
  });

  it('已开始的运行被成员停止后保留同一张卡及原串入口', () => {
    const { container, rerender } = render(<Timeline issue={ISSUE} entries={entries} runs={[running]} supplements={{}} onChanged={() => {}} />);
    const thread = container.querySelector('[data-thread="root"]')!;
    const card = thread.querySelector('[data-inline-run="r1"]')!;
    expect(card).toBeTruthy();

    rerender(<Timeline issue={ISSUE} entries={entries} runs={[stopped]} supplements={{}} onChanged={() => {}} />);
    expect(thread.querySelector('[data-inline-run="r1"]')).toBe(card);
    expect(card.getAttribute('data-inline-status')).toBe('cancelled');
    expect(card.querySelector('[data-inline-summary]')?.textContent).toBe('status.cancelled');
    expect(card.querySelector('button[aria-label="inline.fullLog"]')).toBeTruthy();
    expect(card.querySelector('button[aria-label="stop"]')).toBeNull();
    expect(container.querySelectorAll('[data-inline-run="r1"]')).toHaveLength(1);
  });

  it('重新打开任务时，等触发回复加载，再把历史卡放到原串', () => {
    const newer = makeRun({ id: 'r2', status: 'completed', created_at: '2026-10-24T10:03:00Z' });
    const view = (shownEntries: TimelineEntry[]) => (
      <Timeline issue={ISSUE} entries={shownEntries} runs={[newer, stopped]} supplements={{}} onChanged={() => {}} />
    );
    const { container, rerender } = render(view(entries.slice(0, 1)));
    expect(container.querySelector('[data-inline-run]')).toBeNull();
    rerender(view(entries));
    expect(container.querySelector('[data-thread="root"] [data-inline-run="r1"]')).toBeTruthy();
    expect(container.querySelector('[data-inline-runs-loose]')).toBeNull();
  });

  it.each([
    { cancelled_by_type: 'system' },
    { started_at: null },
    { failure_reason: 'invocation_not_allowed' },
    { trigger_comment_id: null },
  ])('不为取消边界 %j 新增历史卡', (override) => {
    const { container } = render(<Timeline issue={ISSUE} entries={entries} runs={[{ ...stopped, ...override }]} supplements={{}} onChanged={() => {}} />);
    expect(container.querySelector('[data-inline-run]')).toBeNull();
  });
});
