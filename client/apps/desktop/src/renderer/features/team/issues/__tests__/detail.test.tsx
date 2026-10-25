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
import { resetCommentDraftsForTest } from '../../comments/drafts';
import { mentionQueryAt } from '../../comments/CommentEditor';
import { CommentComposer, linkIssueRefs } from '../detail/CommentComposer';
import { ExecutionLog } from '../detail/ExecutionLog';
import { mergeHandoffs, Timeline } from '../detail/Timeline';
import { displayMentions, parseMentions } from '../mentions';
import type { TeamComment, TeamIssue, TeamRun, TimelineEntry } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

/** 往评论框（Tiptap）里打字：光标在末尾 */
function typeInto(label: string, text: string): HTMLElement {
  const el = screen.getByLabelText(label) as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
  act(() => el.editor.commands.insertContent(text));
  return el;
}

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
  localStorage.clear();
  resetCommentDraftsForTest();
  post.mockReset();
  get.mockReset();
  get.mockResolvedValue([]);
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

describe('Timeline workflow & quick actions', () => {
  type Activity = Extract<TimelineEntry, { type: 'activity' }>;
  const activity = (id: string, action: string, details: Record<string, unknown>, at = '2026-10-24T09:00:00Z',
    actor: Partial<Activity> = {}): TimelineEntry => ({
    type: 'activity', id, issue_id: 'i1', actor_type: 'member', actor_id: 'u1', action, details, created_at: at, ...actor,
  });

  it('folds the status / assignee change of a workflow handoff into one sentence', () => {
    const entries = [
      activity('s', 'status_changed', { from: 'todo', to: 'in_review' }),
      activity('a', 'assignee_changed', { to_type: 'employee', to_id: 'e1' }, '2026-10-24T09:00:01Z'),
      activity('h', 'workflow_handoff', { workflow: 'Delivery', status: 'in_review', to_type: 'employee', to_id: 'e1', run: true }, '2026-10-24T09:00:01Z'),
      activity('later', 'status_changed', { from: 'in_review', to: 'done' }, '2026-10-24T10:00:00Z'),
    ];
    expect(mergeHandoffs(entries).map((e) => e.id)).toEqual(['h', 'later']);
    render(<Timeline issue={ISSUE} entries={entries} runs={[]} supplements={{}} onChanged={() => {}} />);
    expect(screen.getByText('activity.workflowHandoff|Alice|statusName.in_review|in_review|Eve')).toBeTruthy();
    expect(document.querySelectorAll('[data-activity]').length).toBe(2);
  });

  it('describes merge-request auto completion and squad leader evaluations', () => {
    render(
      <Timeline
        issue={ISSUE}
        entries={[
          activity('p', 'pr_auto_completed', { from: 'in_review', to: 'done', pull_requests: '!12' }, undefined, { actor_type: 'system', actor_id: '' }),
          activity('q', 'squad_leader_evaluated', { squad_id: 'sq', outcome: 'no_action', reason: 'already done' }, undefined, { actor_type: 'employee', actor_id: 'e1' }),
        ]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    expect(screen.getByText('activity.prAutoCompleted|!12|statusName.done|done')).toBeTruthy();
    expect(screen.getByText('activity.squadEvaluatedReason|Eve|activity.someone|activity.evalOutcome.no_action|already done')).toBeTruthy();
  });

  it('describes the sub-issue wakeup rule with the progress at the time it fired', () => {
    render(
      <Timeline
        issue={ISSUE}
        entries={[activity('w', 'wakeup_triggered', { rule: 'child_done', total: 1, outcome: 'notified' }, undefined, { actor_type: 'system', actor_id: '' })]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    expect(screen.getByText('activity.wakeupTriggered|system.title_all · system.progress|1|1')).toBeTruthy();
  });

  it('renders quick-action comments as a collapsed card', () => {
    render(
      <Timeline
        issue={ISSUE}
        entries={[comment({ id: 'qa', thread_root_id: 'qa', quick_action_id: 'act1', content: '[@Eve](mention://employee/e1)\n\nReview this' })]}
        runs={[]}
        supplements={{}}
        onChanged={() => {}}
      />,
    );
    const card = document.querySelector('[data-quick-action="act1"]')!;
    expect(card.textContent).toContain('card.usedFor|Eve');
    expect(card.querySelector('[aria-expanded="false"]')).toBeTruthy();
  });
});

describe('CommentComposer', () => {
  it('inserts a structured mention from the @ popover and shows trigger outcomes after sending', async () => {
    post.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-preview')) throw new TeamApiError('nf', 'not_found', 404);
      return { id: 'c9', trigger_outcomes: [{ target_type: 'employee', target_id: 'e1', status: 'queued', reason_code: 'queued' }] };
    });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('comment.placeholder', 'hey @Ev');
    fireEvent.mouseDown(screen.getByRole('option', { name: /@Eve/ }));
    // 框里是整块的 chip，发出去是结构化提及
    await waitFor(() => expect(box.textContent).toBe('hey @Eve '));
    expect(box.querySelector('[data-mention="employee"]')?.textContent).toBe('@Eve');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'comment.send' }));
    });
    await waitFor(() => expect(document.querySelector('[data-outcome="queued"]')).toBeTruthy());
    const send = post.mock.calls.find(([p]) => p === '/team/v1/issues/i1/comments');
    expect(send?.[1]).toMatchObject({ content: 'hey [@Eve](mention://employee/e1)', suppress_employee_ids: [] });
  });
});

describe('CommentComposer quick actions', () => {
  it('lists quick actions after "/" and puts the rendered request into the draft', async () => {
    get.mockImplementation(async (path: string) =>
      path.includes('/quick-actions')
        ? [{ id: 'qa1', name: 'Review', description: '', status: 'active', target_name: 'Eve' }]
        : { issues: [] },
    );
    post.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-preview')) throw new TeamApiError('nf', 'not_found', 404);
      if (path.endsWith('/quick-actions/qa1/render')) return { content: '[@Eve](mention://employee/e1) please review' };
      return {};
    });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    await waitFor(() => expect(get).toHaveBeenCalledWith(expect.stringContaining('/quick-actions')));
    const box = typeInto('comment.placeholder', 'note /rev');
    const option = await screen.findByRole('option', { name: /Review/ });
    await act(async () => {
      fireEvent.mouseDown(option);
    });
    await waitFor(() => expect(box.textContent).toBe('note @Eve please review'));
    expect(box.querySelector('[data-mention="employee"]')).toBeTruthy();
    expect(post).not.toHaveBeenCalledWith('/team/v1/issues/i1/comments', expect.anything());
  });
});

describe('CommentComposer steer', () => {
  it('offers "weave into the current turn" when the comment routes to a running employee and sends steer_run_ids', async () => {
    post.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-preview')) return { employees: [{ id: 'e1', name: 'Eve', source: 'mention', reason: '' }], blocked: [] };
      return { id: 'c10', trigger_outcomes: [{ target_type: 'employee', target_id: 'e1', status: 'steered', reason_code: 'steered' }] };
    });
    render(<CommentComposer issue={ISSUE} runs={[run({ id: 'live', status: 'running' })]} />);
    typeInto('comment.placeholder', '[@Eve](mention://employee/e1) also check X');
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
    typeInto('comment.placeholder', 'go [@Eve](mention://employee/e1)');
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
