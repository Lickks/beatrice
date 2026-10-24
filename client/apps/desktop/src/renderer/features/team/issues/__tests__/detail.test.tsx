// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, del } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, del, patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [],
    members: [{ user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' }],
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: (t: string, id: string) => (({ 'member:u1': 'Alice', 'employee:e1': 'Eve' }) as Record<string, string>)[`${t}:${id}`] ?? '',
  }),
}));

import { TeamApiError } from '../../api';
import { CommentComposer, linkIssueRefs, mentionQueryAt } from '../detail/CommentComposer';
import { ExecutionLog } from '../detail/ExecutionLog';
import { Timeline } from '../detail/Timeline';
import { displayMentions, parseMentions } from '../mentions';
import type { TeamComment, TeamIssue, TeamRun, TimelineEntry } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

function comment(over: Partial<TeamComment>): TimelineEntry {
  const base: TeamComment = {
    id: 'c',
    issue_id: 'i1',
    space_id: 's1',
    author_type: 'member',
    author_id: 'u1',
    content: 'hello',
    type: 'comment',
    parent_id: null,
    thread_root_id: 'c',
    resolved_at: null,
    resolved_by_type: null,
    resolved_by_id: null,
    conclusion_comment_id: null,
    source_run_id: null,
    revision: 1,
    deleted_at: null,
    created_at: '2026-10-24T10:00:00Z',
    updated_at: '2026-10-24T10:00:00Z',
    reactions: [],
    attachments: [],
    ...over,
  };
  return { ...base, type: 'comment', comment_type: base.type } as TimelineEntry;
}

function run(over: Partial<TeamRun>): TeamRun {
  return {
    id: 'r',
    space_id: 's1',
    employee_id: 'e1',
    employee_name: 'Eve',
    kind: 'issue',
    issue_id: 'i1',
    status: 'running',
    trigger_source: 'mention',
    trigger_comment_id: null,
    trigger_summary: null,
    attempt: 1,
    failure_reason: null,
    error: null,
    cancelled_by_type: null,
    cancelled_by_id: null,
    cancelled_by_name: '',
    created_at: '2026-10-24T10:00:00Z',
    started_at: null,
    completed_at: null,
    ...over,
  };
}

beforeEach(() => {
  post.mockReset();
  get.mockReset();
  del.mockReset();
});
afterEach(cleanup);

describe('mentions', () => {
  it('parses structured mentions only and renders them bold', () => {
    const text = 'hi [@Eve](mention://employee/e1) and @plain and [ACM-2](mention://issue/i2)';
    expect(parseMentions(text).map((m) => `${m.kind}:${m.id}`)).toEqual(['employee:e1', 'issue:i2']);
    expect(displayMentions(text)).toBe('hi **@Eve** and @plain and **ACM-2**');
    expect(mentionQueryAt('ping @Ev', 8)).toEqual([5, 'Ev']);
    expect(mentionQueryAt('mail a@b', 8)).toBeNull();
  });

  it('turns plain issue identifiers into issue mentions', async () => {
    get.mockResolvedValue({ issues: [{ id: 'i9', identifier: 'ACM-9' }] });
    expect(await linkIssueRefs('see ACM-9 please', 'ACM', 's1')).toBe('see [ACM-9](mention://issue/i9) please');
  });
});

describe('Timeline', () => {
  it('renders activity sentences, tombstones, and folds resolved threads to the conclusion', () => {
    const entries: TimelineEntry[] = [
      { type: 'activity', id: 'a1', issue_id: 'i1', actor_type: 'member', actor_id: 'u1', action: 'run_cancelled', details: { employee_id: 'e1' }, created_at: '2026-10-24T09:00:00Z' },
      comment({ id: 'root', thread_root_id: 'root', content: 'question', resolved_at: '2026-10-24T11:00:00Z', resolved_by_type: 'member', resolved_by_id: 'u1', conclusion_comment_id: 'r2' }),
      comment({ id: 'r1', thread_root_id: 'root', parent_id: 'root', content: 'first answer' }),
      comment({ id: 'r2', thread_root_id: 'root', parent_id: 'root', content: 'the answer' }),
      comment({ id: 'gone', thread_root_id: 'gone', content: '', deleted_at: '2026-10-24T12:00:00Z' }),
    ];
    render(<Timeline issue={ISSUE} entries={entries} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(screen.getByText('activity.runCancelled|Alice|Eve')).toBeTruthy();
    expect(screen.getByText('the answer')).toBeTruthy();
    expect(screen.queryByText('first answer')).toBeNull();
    fireEvent.click(screen.getByText('comment.showReplies|1'));
    expect(screen.getByText('first answer')).toBeTruthy();
    expect(document.querySelector('[data-comment-id="gone"][data-deleted]')?.textContent).toBe('comment.deleted');
  });

  it('shows steer delivery status on the comment', () => {
    render(
      <Timeline
        issue={ISSUE}
        entries={[comment({ id: 'c1', thread_root_id: 'c1' })]}
        runs={[]}
        supplements={{ c1: { id: 'sp', run_id: 'r', comment_id: 'c1', status: 'delivered', failure_reason: null, delivered_at: null } }}
        onChanged={() => {}}
      />,
    );
    expect(document.querySelector('[data-supplement="delivered"]')?.textContent).toBe('steer.status.delivered');
  });
});

describe('CommentComposer', () => {
  it('inserts a structured mention from the @ popover and shows trigger outcomes after sending', async () => {
    post.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-preview')) throw new TeamApiError('nf', 'not_found', 404);
      return { id: 'c9', trigger_outcomes: [{ target_type: 'employee', target_id: 'e1', status: 'queued', reason_code: 'queued' }] };
    });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText('comment.placeholder') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'hey @Ev', selectionStart: 7 } });
    fireEvent.mouseDown(screen.getByRole('option', { name: /@Eve/ }));
    expect(box.value).toBe('hey [@Eve](mention://employee/e1) ');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    await waitFor(() => expect(document.querySelector('[data-outcome="queued"]')).toBeTruthy());
    const send = post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments');
    expect(send?.[1]).toMatchObject({ content: 'hey [@Eve](mention://employee/e1) ', suppress_employee_ids: [] });
  });
});

describe('CommentComposer steer', () => {
  it('offers "weave into the current turn" when the comment routes to a running employee and sends steer_run_ids', async () => {
    post.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-preview')) return { employees: [{ id: 'e1', name: 'Eve', source: 'mention', reason: '' }], blocked: [] };
      return { id: 'c10', trigger_outcomes: [{ target_type: 'employee', target_id: 'e1', status: 'steered', reason_code: 'steered' }] };
    });
    render(<CommentComposer issue={ISSUE} runs={[run({ id: 'live', status: 'running' })]} />);
    fireEvent.change(screen.getByLabelText('comment.placeholder'), {
      target: { value: '[@Eve](mention://employee/e1) also check X', selectionStart: 5 },
    });
    const steer = await screen.findByLabelText('steer.option|Eve', {}, { timeout: 2000 });
    expect((steer as HTMLInputElement).checked).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    await waitFor(() => expect(document.querySelector('[data-outcome="steered"]')).toBeTruthy());
    const send = post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments');
    expect(send?.[1]).toMatchObject({ steer_run_ids: ['live'] });
  });

  it('does not steer when the employee is not running or was unticked', async () => {
    post.mockImplementation(async (path: string) =>
      path.endsWith('/trigger-preview') ? { employees: [{ id: 'e1', name: 'Eve', source: 'mention', reason: '' }], blocked: [] } : { id: 'c11' },
    );
    render(<CommentComposer issue={ISSUE} runs={[run({ id: 'q', status: 'queued' })]} />);
    fireEvent.change(screen.getByLabelText('comment.placeholder'), { target: { value: 'go [@Eve](mention://employee/e1)' } });
    await screen.findByText('preview.willStart', {}, { timeout: 2000 });
    expect(screen.queryByLabelText('steer.option|Eve')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    const send = post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments');
    expect(send?.[1]).toMatchObject({ steer_run_ids: [] });
  });
});

describe('ExecutionLog', () => {
  it('lists active runs first with a stop button, folds history, and offers retry on failed runs', async () => {
    post.mockResolvedValue({});
    const onChanged = vi.fn();
    render(
      <ExecutionLog
        runs={[run({ id: 'live' }), run({ id: 'old', status: 'failed', failure_reason: 'timeout' })]}
        onChanged={onChanged}
      />,
    );
    expect(document.querySelector('[data-run-id="live"]')).toBeTruthy();
    expect(document.querySelector('[data-run-id="old"]')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'stop' }));
    });
    expect(post).toHaveBeenCalledWith('/team/v1/runs/live/cancel');
    fireEvent.click(screen.getByText('history|1'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    });
    expect(post).toHaveBeenCalledWith('/team/v1/runs/old/retry');
    expect(onChanged).toHaveBeenCalledTimes(2);
  });
});
