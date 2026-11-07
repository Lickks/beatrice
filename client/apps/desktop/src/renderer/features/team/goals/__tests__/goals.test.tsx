// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o && 'n' in o ? `${k}:${o.n}` : k), i18n: { language: 'zh-CN' } }),
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));

import { SpaceCatalogProvider } from '../../issues/catalog';
import { GoalDetailPage } from '../../pages/GoalDetailPage';
import { GoalsPage } from '../../pages/GoalsPage';
import {
  buildIssueTree,
  changedFields,
  goalActions,
  groupGoals,
  milestoneTree,
  sectionsReady,
  validBudget,
  type GoalDetail,
  type GoalIteration,
  type LedgerEntry,
  type TeamGoal,
} from '../model';

const goal = (over: Partial<TeamGoal>): TeamGoal => ({
  id: 'g1', space_id: 's1', title: 'Sign-off', description: '', status: 'running',
  scope: 'web/**', constraints: 'no bulk conversion scripts', done_when: 'npm run build exits 0', stop_if: '',
  owner_type: 'employee', owner_id: 'e1', owner_name: 'Eve', proposer_id: 'u1', proposer_name: 'Alice',
  due_date: null, stall_threshold: 3, ladder_level: 0, no_progress: 0, idle_level: 0, evaluation_streak: 0,
  next_iteration_at: null, pending_reasons: [], iteration_count: 0, issue_count: 0,
  token_budget: null, paused: false, paused_at: null, pause_reason: null, pause_detail: null,
  achieved_at: null, evaluated: null,
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', ...over,
});

const NO_ACTIONS = { achieve: false, reopen: false, cancel: false, manage: false, resume: false, answer: false };

const iteration = (over: Partial<GoalIteration>): GoalIteration => ({
  id: 'it1', seq: 1, role: 'work', run_id: null, reasons: [], phase: 'done', submission: '', evaluation_run_id: null,
  verdict: null, passed: null, total: null, progress: true, ladder_level: 0, ledger_missing: false, tokens: 100, started_at: '2026-10-01T00:00:00Z',
  finished_at: null, ...over,
});

const ledgerEntry = (over: Partial<LedgerEntry>): LedgerEntry => ({
  id: 'l1', goal_id: 'g1', kind: 'fact', title: '', detail: '', status: '', parent_id: null, position: 0,
  options: [], default: '', answer: '', answered_by: null, answered_by_name: '', answered_at: null,
  iteration_id: null, author_type: 'employee', author_id: 'e1', author_name: 'Eve',
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', ...over,
});

const milestone = (id: string, parent_id: string | null): LedgerEntry =>
  ledgerEntry({ id, kind: 'milestone', title: id, status: 'todo', parent_id });

describe('goal model', () => {
  it('reads which fields a goal-changed timeline entry is about', () => {
    expect(changedFields('checks, token_budget')).toEqual(['checks', 'token_budget']);
    expect(changedFields('')).toEqual([]);
  });

  it('groups by status in lifecycle order, paused first, empty groups dropped', () => {
    const groups = groupGoals([
      goal({ id: 'a', status: 'achieved' }),
      goal({ id: 'b', status: 'running', updated_at: '2026-10-03' }),
      goal({ id: 'c', status: 'running', paused: true, updated_at: '2026-10-01' }),
      goal({ id: 'd', status: 'cancelled' }),
    ]);
    expect(groups.map((g) => [g.status, g.goals.map((x) => x.id)])).toEqual([
      ['running', ['c', 'b']],
      ['achieved', ['a']],
      ['cancelled', ['d']],
    ]);
  });

  it('action buttons follow status and who is looking', () => {
    expect(goalActions(goal({ status: 'running' }), 'u1', 'member')).toEqual({
      achieve: true, reopen: false, cancel: true, manage: true, resume: false, answer: true,
    });
    // 普通成员只能回答决策
    expect(goalActions(goal({ status: 'running' }), 'u9', 'member')).toEqual({ ...NO_ACTIONS, answer: true });
    // 暂停的目标管理者能继续
    expect(goalActions(goal({ status: 'running', paused: true }), 'u9', 'admin')).toMatchObject({ resume: true });
    // 达成之后只能重开
    expect(goalActions(goal({ status: 'achieved' }), 'u1', 'owner')).toEqual({ ...NO_ACTIONS, reopen: true });
    expect(goalActions(goal({ status: 'cancelled' }), 'u1', 'owner')).toEqual(NO_ACTIONS);
  });

  it('needs the objective and the done conditions', () => {
    expect(sectionsReady({ title: 'Ship', done_when: 'build passes' })).toBe(true);
    expect(sectionsReady({ title: 'Ship', done_when: '  ' })).toBe(false);
    expect(sectionsReady({ title: '', done_when: 'build passes' })).toBe(false);
  });

  it('builds the milestone tree; orphans whose parent is outside the group become roots', () => {
    const tree = milestoneTree([milestone('a', null), milestone('b', 'a'), milestone('d', 'outside')]);
    expect(tree.map((n) => n.entry.id)).toEqual(['a', 'd']);
    expect(tree[0].children.map((n) => n.entry.id)).toEqual(['b']);
  });

  it('builds the issue tree; orphans whose parent is outside the goal become roots', () => {
    const issue = (id: string, parent_id: string | null) =>
      ({ id, identifier: id, title: id, status: 'todo', parent_id, creator_type: 'employee', creator_id: 'e1', assignee_type: null, assignee_id: null }) as const;
    const tree = buildIssueTree([issue('a', null), issue('b', 'a'), issue('c', 'b'), issue('d', 'outside')]);
    expect(tree.map((n) => n.issue.id)).toEqual(['a', 'd']);
    expect(tree[0].children[0].issue.id).toBe('b');
    expect(tree[0].children[0].children[0].issue.id).toBe('c');
  });

  it('the token budget is required and must be a positive integer', () => {
    expect(validBudget('')).toBe(false);
    expect(validBudget('1000')).toBe(true);
    expect(validBudget('0')).toBe(false);
    expect(validBudget('1.5')).toBe(false);
  });
});

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

function respond(routes: Record<string, unknown>) {
  api.get.mockImplementation(async (path: string) => {
    if (path in routes) return routes[path];
    if (path === '/team/v1/me') return { id: 'u1', username: 'alice', display_name: 'Alice' };
    if (path === '/team/v1/spaces/s1/members') return [{ user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' }];
    if (path === '/team/v1/spaces/s1/employees?include_archived=true') return [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null }];
    if (path.startsWith('/team/v1/spaces/s1/')) return [];
    throw new Error(`unexpected ${path}`);
  });
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/team/:spaceId/goals" element={<SpaceCatalogProvider><GoalsPage /></SpaceCatalogProvider>} />
        <Route path="/team/:spaceId/goals/:goalId" element={<SpaceCatalogProvider><GoalDetailPage /></SpaceCatalogProvider>} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  teamQueryClient.clear();
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
});
afterEach(cleanup);

describe('GoalsPage', () => {
  it('lists goals grouped by status with owner, latest evaluation, paused tag and due date; row opens detail', async () => {
    respond({
      '/team/v1/spaces/s1/goals': [
        goal({ id: 'g1', title: 'Coverage', status: 'running', paused: true, evaluated: { met: 1, total: 2 }, due_date: '2026-12-01' }),
        goal({ id: 'g2', title: 'Done one', status: 'achieved' }),
      ],
    });
    renderAt('/team/s1/goals');
    const active = await screen.findByRole('region', { name: 'status.running' });
    expect(within(active).getByText('Coverage')).toBeTruthy();
    expect(within(active).getByTestId('goal-paused-tag')).toBeTruthy();
    expect(within(active).getByText('1/2')).toBeTruthy();
    expect(within(active).getByText('2026-12-01')).toBeTruthy();
    expect(within(active).getByText('Eve')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'status.achieved' })).getByText('Done one')).toBeTruthy();
    fireEvent.click(within(active).getByText('Coverage'));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/goals/g1');
  });

  it('draws a skeleton on first load instead of the empty state, then the empty state once loaded and truly empty', async () => {
    let release: (v: unknown) => void = () => {};
    respond({ '/team/v1/spaces/s1/goals': new Promise((r) => (release = r)) });
    const { container } = renderAt('/team/s1/goals');
    await waitFor(() => expect(container.querySelectorAll('[data-skeleton]').length).toBeGreaterThan(0));
    expect(screen.queryByText('page.empty')).toBeNull();
    await act(async () => release([]));
    await screen.findByText('page.empty');
    expect(container.querySelector('[data-skeleton]')).toBeNull();
  });

  it('creates a goal from its five sections; objective, done conditions, owner and budget are required', async () => {
    respond({ '/team/v1/spaces/s1/goals': [] });
    api.post.mockResolvedValue(goal({ id: 'g9' }));
    renderAt('/team/s1/goals');
    await screen.findByText('page.empty');
    fireEvent.click(screen.getByRole('button', { name: /page.new/ }));
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Ship A' } });
    fireEvent.click(screen.getByRole('button', { name: 'field.owner' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Eve' }));
    const create = screen.getByRole('button', { name: 'action.create' });
    expect((create as HTMLButtonElement).disabled).toBe(true); // 达成条件必填
    fireEvent.change(screen.getByLabelText('section.done_when'), { target: { value: 'npm run build exits 0' } });
    fireEvent.change(screen.getByLabelText('section.constraints'), { target: { value: ' no bulk scripts ' } });
    fireEvent.change(screen.getByLabelText('section.stop_if'), { target: { value: 'a schema change' } });
    expect((screen.getByLabelText('field.tokenBudget') as HTMLInputElement).value).toBe('1000000');
    expect((create as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('field.tokenBudget'), { target: { value: '' } });
    expect((create as HTMLButtonElement).disabled).toBe(true); // 额度必填
    fireEvent.change(screen.getByLabelText('field.tokenBudget'), { target: { value: '1000' } });
    expect((create as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText('create.achieveHint')).toBeTruthy();
    expect(screen.getByText('section.done_whenHint')).toBeTruthy();
    fireEvent.click(create);
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [url, body] = api.post.mock.calls[0];
    expect(url).toBe('/team/v1/spaces/s1/goals');
    expect(body).toEqual({
      title: 'Ship A', description: '', scope: '', constraints: 'no bulk scripts', done_when: 'npm run build exits 0',
      stop_if: 'a schema change', owner_type: 'employee', owner_id: 'e1', due_date: null, token_budget: 1000,
    });
    for (const retired of ['checks', 'key_results', 'review_interval_seconds']) expect(body).not.toHaveProperty(retired);
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s1/goals/g9'));
  });
});

describe('GoalDetailPage', () => {
  const detail = (over: Partial<GoalDetail> = {}) => ({
    ...goal(over),
    evaluation: {
      verdict: 'not_met' as const, summary: 'build still fails', iteration: 6, run_id: 'r6', at: '2026-10-05T00:00:00Z',
      items: [
        { condition: 'npm run build exits 0', met: false, evidence: 'exit 1: missing component' },
        { condition: 'no bulk conversion scripts', met: true, evidence: 'no scripts in the diff' },
      ],
    },
    iterations: [
      iteration({ id: 'it7', seq: 7, progress: true, submission: 'all done' }),
      iteration({ id: 'it6', seq: 6, role: 'restart', ladder_level: 1, progress: false, passed: 1, total: 2,
        verdict: { verdict: 'not_met', items: [], summary: 'build still fails' } }),
      iteration({ id: 'it5', seq: 5, phase: 'abandoned', progress: null, passed: null, total: null }),
      iteration({ id: 'it4', seq: 4 }),
      iteration({ id: 'it3', seq: 3 }),
      iteration({ id: 'it2', seq: 2 }),
      iteration({ id: 'it1', seq: 1 }),
    ],
    ledger: {
      milestones: [milestone('m1', null), { ...milestone('m2', 'm1'), status: 'doing' }],
      attempts: [ledgerEntry({ id: 'a1', kind: 'attempt', title: 'Tried A', detail: 'pytest failed', status: 'failed' })],
      facts: [ledgerEntry({ id: 'f1', kind: 'fact', title: 'Uses Postgres', detail: 'connection string in env' })],
      decisions: [ledgerEntry({
        id: 'd1', kind: 'decision', title: 'Which DB?', detail: 'Need one store', status: 'open',
        options: ['Postgres', 'SQLite'], default: 'Postgres',
      })],
    },
    wait: { kind: 'work' as const, iteration: 2, role: 'work' as const, runs: 1 },
    usage: {
      cost_usd: 1.5, run_count: 3, input_tokens: 1000, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
      burn_per_day: 2000, budget: { goal_id: 'g1', limit: 10000, used: 3000 }, projected_exhaust_at: '2026-10-20T00:00:00Z',
    },
    merge_requests: [],
    issues: [
      { id: 'i1', identifier: 'S-1', title: 'RTL', status: 'in_progress', parent_id: null, creator_type: 'employee', creator_id: 'e1', assignee_type: 'employee', assignee_id: 'e1' },
      { id: 'i2', identifier: 'S-2', title: 'Lint', status: 'todo', parent_id: 'i1', creator_type: 'member', creator_id: 'u1', assignee_type: null, assignee_id: null },
    ],
    updates: [
      { id: 'u1', goal_id: 'g1', kind: 'comment', author_type: 'member', author_id: 'u1', author_name: 'Alice', run_id: null, content: 'round 1 comment', event: '', created_at: '2026-10-02T00:00:00Z' },
      { id: 'u2', goal_id: 'g1', kind: 'system', author_type: 'system', author_id: '', author_name: '', run_id: null, content: '', event: 'verified', created_at: '2026-10-03T00:00:00Z' },
      { id: 'u3', goal_id: 'g1', kind: 'system', author_type: 'member', author_id: 'u1', author_name: 'Alice', run_id: null, content: 'done_when, token_budget', event: 'goal_changed', created_at: '2026-10-04T00:00:00Z' },
    ],
    ...over,
  });

  it('renders the five sections, the latest evaluation, issue tree, ledger, iterations and timeline', async () => {
    respond({ '/team/v1/goals/g1': detail() });
    renderAt('/team/s1/goals/g1');

    const sections = await screen.findByRole('region', { name: 'section.title' });
    expect(within(sections).getByText('web/**')).toBeTruthy();
    expect(within(sections).getByText('no bulk conversion scripts')).toBeTruthy();
    expect(within(sections).getByText('npm run build exits 0')).toBeTruthy();
    expect(within(sections).getByText('section.none')).toBeTruthy(); // 停止条件没写
    const evaluation = screen.getByTestId('goal-evaluation');
    expect(evaluation.textContent).toContain('evaluation.verdict.not_met');
    expect(evaluation.textContent).toContain('build still fails');
    expect(within(evaluation).getByText('exit 1: missing component')).toBeTruthy();
    expect(evaluation.querySelectorAll('[data-met="false"]').length).toBe(1);
    expect(screen.getByText('evaluation.progress')).toBeTruthy();

    expect(screen.getByTestId('goal-wait').textContent).toContain('wait.work:2');

    const ledger = screen.getByRole('region', { name: 'ledger.title' });
    expect(within(ledger).getByText('ledger.milestones')).toBeTruthy();
    expect(within(ledger).getByText('m1')).toBeTruthy();
    expect(within(ledger).getByText('milestone.doing')).toBeTruthy();
    expect(within(ledger).getByText('Tried A')).toBeTruthy();
    expect(within(ledger).getByText('attempt.failed')).toBeTruthy();
    expect(within(ledger).getByText('Uses Postgres')).toBeTruthy();
    expect(within(ledger).getByText('Which DB?')).toBeTruthy();
    expect(within(ledger).getByText('Postgres')).toBeTruthy();
    expect(within(ledger).getByText('ledger.default')).toBeTruthy();

    const iterations = screen.getByRole('region', { name: 'iteration.title' });
    expect(within(iterations).getByText('iteration.seq:7')).toBeTruthy();
    expect(within(iterations).getAllByText('iteration.role.work').length).toBeGreaterThan(0);
    expect(within(iterations).getByText('iteration.role.restart')).toBeTruthy();
    expect(within(iterations).getByText('iteration.submitted')).toBeTruthy();
    expect(within(iterations).getByText(/evaluation\.verdict\.not_met · 1 \/ 2/)).toBeTruthy();
    expect(within(iterations).getAllByText('iteration.progress').length).toBeGreaterThan(0);
    expect(within(iterations).getByText('iteration.abandoned')).toBeTruthy();
    expect(within(iterations).queryByText('iteration.seq:2')).toBeNull();
    fireEvent.click(within(iterations).getByRole('button', { name: 'iteration.more' }));
    expect(within(iterations).getByText('iteration.seq:2')).toBeTruthy();

    const tree = screen.getByRole('list', { name: 'detail.issues' });
    const rows = within(tree).getAllByRole('button');
    expect(rows.map((r) => r.getAttribute('data-issue-id'))).toEqual(['i1', 'i2']);
    expect(rows[1].style.paddingLeft).toBe('32px');
    expect(screen.queryByText('detail.subGoals')).toBeNull();
    expect(screen.queryByRole('region', { name: 'verifier.title' })).toBeNull();

    const timeline = screen.getByRole('list', { name: 'timeline.title' });
    expect(within(timeline).getByText('round 1 comment')).toBeTruthy();
    expect(within(timeline).getByText('event.verified')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/(?:stalled|kr|plan)\./);

    fireEvent.click(rows[0]);
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/i1');
  });

  it('lets the proposer change the token budget from the properties, with no contract card', async () => {
    api.patch.mockResolvedValue({});
    respond({ '/team/v1/goals/g1': detail({ token_budget: 10000 }) });
    renderAt('/team/s1/goals/g1');
    const edit = await screen.findByRole('button', { name: 'budget.edit' });
    expect(screen.queryByTestId('goal-contract')).toBeNull();
    expect(screen.queryByLabelText('field.mergePolicy')).toBeNull();
    fireEvent.click(edit);
    fireEvent.change(await screen.findByLabelText('field.tokenBudget'), { target: { value: '50000' } });
    fireEvent.click(screen.getByRole('button', { name: 'budget.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/goals/g1', { token_budget: 50000 }));
  });

  it('shows what the goal is waiting for, including the ladder level', async () => {
    respond({ '/team/v1/goals/g1': detail({ ladder_level: 1 }) });
    renderAt('/team/s1/goals/g1');
    const wait = await screen.findByTestId('goal-wait');
    expect(wait.textContent).toContain('wait.work:2');
    expect(wait.textContent).toContain('ladder.1');
  });

  it('lets the proposer edit the sections and sends only what changed', async () => {
    api.patch.mockResolvedValue({});
    respond({ '/team/v1/goals/g1': detail() });
    renderAt('/team/s1/goals/g1');
    const sections = await screen.findByRole('region', { name: 'section.title' });
    fireEvent.click(within(sections).getByRole('button', { name: 'section.edit' }));
    fireEvent.change(await screen.findByLabelText('section.stop_if'), { target: { value: 'needs a schema change' } });
    fireEvent.click(screen.getByRole('button', { name: 'section.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/goals/g1', { stop_if: 'needs a schema change' }));

    cleanup();
    teamQueryClient.clear();
    respond({ '/team/v1/goals/g1': detail({ proposer_id: 'u9' }) });
    renderAt('/team/s1/goals/g1');
    const readOnly = await screen.findByRole('region', { name: 'section.title' });
    expect(within(readOnly).queryByRole('button', { name: 'section.edit' })).toBeNull();
  });

  it('answers an open ledger decision', async () => {
    api.post.mockResolvedValue({});
    respond({ '/team/v1/goals/g1': detail() });
    renderAt('/team/s1/goals/g1');
    const ledger = await screen.findByRole('region', { name: 'ledger.title' });
    fireEvent.change(within(ledger).getByLabelText('ledger.answer'), { target: { value: 'Postgres' } });
    fireEvent.click(within(ledger).getByRole('button', { name: 'ledger.answer' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goal-ledger/d1/answer', { answer: 'Postgres' }));
  });

  it('renders an escalated pause packet with every option and replies with a comment', async () => {
    api.post.mockResolvedValue({});
    respond({
      '/team/v1/goals/g1': detail({
        paused: true,
        pause_reason: 'escalated',
        wait: { kind: 'paused', reason: 'escalated' },
        pause_detail: {
          summary: 'Stuck on the migration',
          tried: 'Two approaches both failed',
          options: ['Rewrite the loader', 'Drop the old table'],
          recommendation: 'Go with the rewrite, it is reversible',
          partial: 'Schema is ready',
        },
      }),
    });
    renderAt('/team/s1/goals/g1');
    const banner = await screen.findByTestId('goal-paused-banner');
    expect(banner.textContent).toContain('pause.reason.escalated');
    expect(within(banner).getByText('Rewrite the loader')).toBeTruthy();
    expect(within(banner).getByText('Drop the old table')).toBeTruthy();
    expect(banner.textContent).toContain('pause.recommendation');
    expect(within(banner).getByText('Go with the rewrite, it is reversible')).toBeTruthy();
    expect(within(banner).getByText('Schema is ready')).toBeTruthy();
    expect(banner.textContent).toContain('pause.partial');

    fireEvent.change(within(banner).getByLabelText('pause.replyPlaceholder'), { target: { value: 'try B' } });
    fireEvent.click(within(banner).getByRole('button', { name: 'pause.reply' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/comments', { content: 'try B' }));
  });

  it('renders comments and system events in the timeline without progress reports', async () => {
    respond({ '/team/v1/goals/g1': detail() });
    renderAt('/team/s1/goals/g1');
    const timeline = await screen.findByRole('list', { name: 'timeline.title' });
    expect(within(timeline).getByText('round 1 comment')).toBeTruthy();
    expect(within(timeline).getByText('event.verified')).toBeTruthy();
    const changed = timeline.querySelectorAll('[data-update-kind="system"]')[1].textContent ?? '';
    expect(changed).toContain('event.goal_changed');
    expect(changed).toContain('changedField.done_when');
    expect(changed).toContain('changedField.token_budget');
    expect(screen.queryByText('timeline.reported')).toBeNull();
  });

  it('hides empty ledger and iteration sections instead of drawing bare headers', async () => {
    respond({
      '/team/v1/goals/g1': detail({
        ledger: { milestones: [], attempts: [], facts: [], decisions: [] },
        iterations: [],
      }),
    });
    renderAt('/team/s1/goals/g1');
    await screen.findByRole('region', { name: 'section.title' });
    expect(screen.queryByRole('region', { name: 'ledger.title' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'iteration.title' })).toBeNull();
  });
});
