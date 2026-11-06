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
  checkDraftValid,
  checkInputOf,
  COMPARATOR_SIGN,
  contractDraftOf,
  contractDraftValid,
  contractFields,
  contractPatch,
  emptyCheck,
  emptyContractDraft,
  goalActions,
  groupGoals,
  metricSeries,
  milestoneTree,
  parseContractUpdate,
  sparkPoints,
  verifierIssue,
  verifierProgress,
  type GoalCheckResult,
  type LedgerEntry,
  type TeamGoal,
} from '../model';

const goal = (over: Partial<TeamGoal>): TeamGoal => ({
  id: 'g1', space_id: 's1', parent_id: null, title: 'Sign-off', description: '', status: 'running',
  owner_type: 'employee', owner_id: 'e1', owner_name: 'Eve', proposer_id: 'u1', proposer_name: 'Alice',
  due_date: null, stall_threshold: 3, auto_achieve: false, consultant_id: null, consultant_name: '',
  verifier_confirmed_at: null, verified_at: null, ladder_level: 0, no_progress: 0, idle_level: 0,
  next_iteration_at: null, pending_reasons: [], iteration_count: 0, issue_count: 0,
  scope: '', scope_project_ids: [], scope_projects: [], constraints: '', protected_paths: [], token_budget: null,
  merge_policy: 'gate', ssh_hosts: null, paused: false, paused_at: null, pause_reason: null, pause_detail: null,
  contract_version: 1, checks_running: false, verifier: { passed: 0, total: 0, manual_passed: 0, manual_total: 0 },
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', ...over,
});

const NO_ACTIONS = {
  confirmVerifier: false, achieve: false, reopen: false, cancel: false,
  manage: false, runChecks: false, resume: false, answer: false,
};

const checkResult = (metric_value: number | null): GoalCheckResult => ({
  id: 'r1', check_id: 'c1', iteration_id: null, merge_request_id: null, purpose: 'iteration', state: 'passed',
  exit_code: 0, metric_value, ref: '', output: '', created_at: '2026-10-01T00:00:00Z',
});

const milestone = (id: string, parent_id: string | null): LedgerEntry => ({
  id, goal_id: 'g1', kind: 'milestone', title: id, detail: '', status: 'todo', parent_id, position: 0,
  options: [], default: '', answer: '', answered_by: null, answered_by_name: '', answered_at: null,
  iteration_id: null, author_type: 'employee', author_id: 'e1', author_name: 'Eve',
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
});

describe('goal model', () => {
  it('parses the contract-updated timeline content into version and field keys', () => {
    expect(parseContractUpdate('v3: checks, key_results')).toEqual({ version: 3, fields: ['checks', 'key_results'] });
    expect(parseContractUpdate('v2: scope')).toEqual({ version: 2, fields: ['scope'] });
    expect(parseContractUpdate('something else')).toBeNull();
  });

  it('groups by status in lifecycle order, paused first, empty groups dropped', () => {
    const groups = groupGoals([
      goal({ id: 'a', status: 'achieved' }),
      goal({ id: 'b', status: 'running', updated_at: '2026-10-03' }),
      goal({ id: 'c', status: 'running', paused: true, updated_at: '2026-10-01' }),
      goal({ id: 'd', status: 'drafting' }),
    ]);
    expect(groups.map((g) => [g.status, g.goals.map((x) => x.id)])).toEqual([
      ['drafting', ['d']],
      ['running', ['c', 'b']],
      ['achieved', ['a']],
    ]);
  });

  it('spark points span the width and fit target and values', () => {
    const { points, targetY } = sparkPoints([0, 50, 100], 100, 100, 20);
    expect(points).toBe('0,18 50,10 100,2');
    expect(targetY).toBe(2);
    expect(sparkPoints([5, 5], 5, 10, 20)).toEqual({ points: '0,10 10,10', targetY: 10 });
  });

  it('action buttons follow status and who is looking', () => {
    expect(goalActions(goal({ status: 'drafting' }), 'u1', 'member')).toEqual({
      confirmVerifier: true, achieve: false, reopen: false, cancel: true, manage: true, runChecks: false, resume: false, answer: true,
    });
    // admin 不能替提出人确认判据
    expect(goalActions(goal({ status: 'drafting' }), 'u9', 'admin')).toMatchObject({ confirmVerifier: false, cancel: true, answer: true });
    // 普通成员在起草阶段只能回答决策
    expect(goalActions(goal({ status: 'drafting' }), 'u9', 'member')).toEqual({ ...NO_ACTIONS, answer: true });
    // running 也能由管理者直接确认达成
    expect(goalActions(goal({ status: 'running' }), 'u9', 'owner')).toMatchObject({
      achieve: true, reopen: false, runChecks: true, cancel: true, manage: true, answer: true,
    });
    // verified 能退回、复核
    expect(goalActions(goal({ status: 'verified' }), 'u1', 'member')).toMatchObject({
      confirmVerifier: false, achieve: true, reopen: true, runChecks: true,
    });
    // 暂停的目标管理者能继续
    expect(goalActions(goal({ status: 'running', paused: true }), 'u9', 'admin')).toMatchObject({ resume: true });
    expect(goalActions(goal({ status: 'running' }), 'u9', 'admin')).toMatchObject({ resume: false });
    // 达成之后什么都没有
    expect(goalActions(goal({ status: 'achieved' }), 'u1', 'owner')).toEqual(NO_ACTIONS);
  });

  it('verifier progress adds command and manual checks', () => {
    expect(verifierProgress(goal({ verifier: { passed: 2, total: 3, manual_passed: 1, manual_total: 2 } }))).toEqual({ met: 3, total: 5 });
    expect(verifierProgress(goal({ verifier: { passed: 0, total: 0, manual_passed: 0, manual_total: 0 } }))).toEqual({ met: 0, total: 0 });
  });

  it('metric series keeps only the rounds that read a number', () => {
    expect(metricSeries({ history: [checkResult(3), checkResult(null), checkResult(5)] })).toEqual([3, 5]);
    expect(metricSeries({ history: [checkResult(3), { ...checkResult(9), purpose: 'merge' }] })).toEqual([3]);
    expect(metricSeries({})).toEqual([]);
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

  it('validates and submits checks with a metric and protects', () => {
    const base = { ...emptyCheck(), name: 'unit', command: 'pytest', projectId: 'p1', timeout: '120' };
    expect(checkDraftValid(base)).toBe(true);
    expect(checkInputOf(base)).toEqual({ kind: 'command', name: 'unit', command: 'pytest', project_id: 'p1', timeout_seconds: 120 });

    const withMetric = {
      ...base, metricPattern: 'coverage: (\\d+)', metricComparator: 'gte' as const,
      metricTarget: '95', metricUnit: '%', protects: ['tests/**'],
    };
    expect(checkDraftValid(withMetric)).toBe(true);
    expect(checkInputOf(withMetric)).toEqual({
      kind: 'command', name: 'unit', command: 'pytest', project_id: 'p1', timeout_seconds: 120,
      metric: { pattern: 'coverage: (\\d+)', comparator: 'gte', target: 95, unit: '%' },
      protects: ['tests/**'],
    });

    // 只有 pattern 没 target 判无效
    expect(checkDraftValid({ ...base, metricPattern: '(\\d+)', metricTarget: '' })).toBe(false);
    expect(checkDraftValid({ ...base, metricPattern: '(\\d+)', metricTarget: 'ninety' })).toBe(false);
    expect(checkDraftValid({ ...emptyCheck('manual'), name: 'ui ok' })).toBe(true);
    expect(checkInputOf({ ...emptyCheck('manual'), name: 'ui ok' })).toEqual({ kind: 'manual', name: 'ui ok' });
  });

  it('verifier draft blocks half-written checks; an empty list is fine', () => {
    expect(verifierIssue([])).toBeNull();
    expect(verifierIssue([emptyCheck()])).toBeNull();
    expect(verifierIssue([{ ...emptyCheck('manual'), name: 'ui ok' }])).toBeNull();
    expect(verifierIssue([{ ...emptyCheck(), name: 'unit', command: 'pytest', projectId: 'p1' }])).toBeNull();
    expect(verifierIssue([{ ...emptyCheck(), command: 'pytest' }])).toBe('invalid');
    expect(verifierIssue([{ ...emptyCheck(), name: 'unit' }])).toBe('invalid');
  });

  it('contract fields carry merge policy and auto-achieve, never the retired limits', () => {
    const d = {
      ...emptyContractDraft(), scope: ' api ', tokenBudget: '1000', mergePolicy: 'approve' as const,
      autoAchieve: true, limitSsh: true, sshHosts: ['h1'],
    };
    const fields = contractFields(d);
    expect(fields).toEqual({
      scope: 'api', scope_project_ids: [], constraints: '', protected_paths: [], token_budget: 1000,
      merge_policy: 'approve', auto_achieve: true, ssh_hosts: ['h1'],
    });
    expect('fail_limit' in fields).toBe(false);
    expect('stop_when' in fields).toBe(false);

    const g = goal({ scope: 'api', token_budget: 1000, merge_policy: 'gate', auto_achieve: false, ssh_hosts: null });
    const draft = contractDraftOf(g);
    expect(draft).toMatchObject({ tokenBudget: '1000', mergePolicy: 'gate', autoAchieve: false });
    expect(contractPatch(g, contractFields(draft))).toEqual({});
    expect(contractPatch(g, contractFields({ ...draft, tokenBudget: '', mergePolicy: 'approve', autoAchieve: true })))
      .toEqual({ token_budget: null, merge_policy: 'approve', auto_achieve: true });
  });

  it('the root budget is required; sub-goals and edits may leave it empty', () => {
    expect(contractDraftValid({ ...emptyContractDraft(), tokenBudget: '' }, { requireBudget: true })).toBe(false);
    expect(contractDraftValid({ ...emptyContractDraft(), tokenBudget: '' }, { requireBudget: false })).toBe(true);
    expect(contractDraftValid({ ...emptyContractDraft(), tokenBudget: '1000' }, { requireBudget: true })).toBe(true);
    expect(contractDraftValid({ ...emptyContractDraft(), tokenBudget: '0' }, { requireBudget: true })).toBe(false);
    expect(contractDraftValid({ ...emptyContractDraft(), tokenBudget: '1.5' }, { requireBudget: false })).toBe(false);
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
  it('lists goals grouped by status with owner, progress, stalled tag and due date; row opens detail', async () => {
    respond({
      '/team/v1/spaces/s1/goals': [
        goal({ id: 'g1', title: 'Coverage', stalled: true, done_progress: { met: 1, total: 2 }, due_date: '2026-12-01' }),
        goal({ id: 'g2', title: 'Plan me', status: 'planning' }),
      ],
    });
    renderAt('/team/s1/goals');
    const active = await screen.findByRole('region', { name: 'status.active' });
    expect(within(active).getByText('Coverage')).toBeTruthy();
    expect(within(active).getByTestId('goal-stalled-tag')).toBeTruthy();
    expect(within(active).getByText('1/2')).toBeTruthy();
    expect(within(active).getByText('2026-12-01')).toBeTruthy();
    expect(within(active).getByText('Eve')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'status.planning' })).getByText('Plan me')).toBeTruthy();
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

  it('creates a goal with two key results and the defaults', async () => {
    respond({ '/team/v1/spaces/s1/goals': [] });
    api.post.mockResolvedValue(goal({ id: 'g9' }));
    renderAt('/team/s1/goals');
    await screen.findByText('page.empty');
    fireEvent.click(screen.getByRole('button', { name: /page.new/ }));
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Ship A' } });
    fireEvent.click(screen.getByRole('button', { name: /create.moreFields/ }));
    fireEvent.click(screen.getByRole('button', { name: /create.addKr/ }));
    const names = screen.getAllByLabelText('kr.name');
    const targets = screen.getAllByLabelText('kr.target');
    fireEvent.change(names[0], { target: { value: 'coverage' } });
    fireEvent.change(targets[0], { target: { value: '95' } });
    fireEvent.change(names[1], { target: { value: 'bugs' } });
    fireEvent.keyDown(screen.getAllByRole('combobox', { name: 'kr.comparator' })[1], { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: COMPARATOR_SIGN.lte }));
    fireEvent.change(targets[1], { target: { value: '0' } });
    fireEvent.change(screen.getAllByLabelText('kr.current')[1], { target: { value: '7' } });
    const create = screen.getByRole('button', { name: 'action.create' });
    expect((create as HTMLButtonElement).disabled).toBe(true); // 还没选负责人
    fireEvent.click(screen.getByRole('button', { name: 'field.owner' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Eve' }));
    fireEvent.click(create);
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0]).toEqual([
      '/team/v1/spaces/s1/goals',
      {
        title: 'Ship A', description: '',
        key_results: [
          { name: 'coverage', comparator: 'gte', target_value: 95, current_value: 0, unit: '' },
          { name: 'bugs', comparator: 'lte', target_value: 0, current_value: 7, unit: '' },
        ],
        checks: [],
        scope: '', scope_project_ids: [], constraints: '', protected_paths: [], token_budget: null, fail_limit: 3, stop_when: '', ssh_hosts: null,
        require_plan_confirm: true, require_merge_approval: true,
        owner_type: 'employee', owner_id: 'e1', due_date: null, parent_id: null,
        review_interval_seconds: 86400, stall_threshold: 3,
      },
    ]);
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s1/goals/g9'));
  });
});

describe('GoalDetailPage', () => {
  const detail = (over: Partial<TeamGoal> = {}) => ({
    ...goal(over),
    key_results: [
      { id: 'k1', name: 'coverage', comparator: 'gte', target_value: 95, current_value: 60, start_value: 0, unit: '%', met: false,
        history: [{ prev_value: 0, value: 60, created_at: '2026-10-02' }] },
      { id: 'k2', name: 'bugs', comparator: 'lte', target_value: 0, current_value: 0, start_value: 7, unit: '', met: true, history: [] },
    ],
    progress: { met: 1, total: 2 },
    done_progress: { met: 1, total: 2 },
    checks: [],
    merge_requests: [],
    issues: [
      { id: 'i1', identifier: 'S-1', title: 'RTL', status: 'in_progress', parent_id: null, creator_type: 'employee', creator_id: 'e1', assignee_type: 'employee', assignee_id: 'e1' },
      { id: 'i2', identifier: 'S-2', title: 'Lint', status: 'todo', parent_id: 'i1', creator_type: 'member', creator_id: 'u1', assignee_type: null, assignee_id: null },
    ],
    sub_goals: [goal({ id: 'g2', title: 'Child', parent_id: 'g1' })],
    updates: [
      { id: 'u1', kind: 'report', author_type: 'employee', author_id: 'e1', content: 'round 1', achievements: 'wrote tests', next_steps: 'more',
        risks: '', decisions: ['pick simulator'], kr_changes: [{ name: 'coverage', prev_value: 0, value: 60, evidence: [{ type: 'ci', url: 'https://ci/1' }] }],
        event: '', created_at: '2026-10-02T00:00:00Z' },
      { id: 'u2', kind: 'system', author_type: 'system', author_id: '', content: '', achievements: '', next_steps: '', risks: '', decisions: [], kr_changes: [], event: 'stalled', created_at: '2026-10-03T00:00:00Z' },
      { id: 'u3', kind: 'system', author_type: 'member', author_id: 'u1', content: 'v3: checks, key_results', achievements: '', next_steps: '', risks: '', decisions: [], kr_changes: [], event: 'contract_updated', created_at: '2026-10-04T00:00:00Z' },
    ],
    usage: { cost_usd: 1.5, run_count: 3, input_tokens: 1000, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
  });

  it('shows key result cards with trend, the issue tree, sub-goals and the timeline', async () => {
    respond({ '/team/v1/goals/g1': detail() });
    renderAt('/team/s1/goals/g1');
    const krs = await screen.findByRole('region', { name: 'detail.doneConditions' });
    expect(within(krs).getByText('60%')).toBeTruthy();
    expect(within(krs).getAllByTestId('kr-sparkline')).toHaveLength(2);
    expect(within(krs).getByText('kr.met')).toBeTruthy();
    const tree = screen.getByRole('list', { name: 'detail.issues' });
    const rows = within(tree).getAllByRole('button');
    expect(rows.map((r) => r.getAttribute('data-issue-id'))).toEqual(['i1', 'i2']);
    expect(rows[1].style.paddingLeft).toBe('32px');
    fireEvent.click(rows[0]);
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/i1');
  });

  it('timeline renders a report with key result changes, evidence and decisions', async () => {
    respond({ '/team/v1/goals/g1': detail() });
    renderAt('/team/s1/goals/g1');
    const timeline = await screen.findByRole('list', { name: 'timeline.title' });
    expect(within(timeline).getByText('pick simulator')).toBeTruthy();
    expect(within(timeline).getByText('0 → 60')).toBeTruthy();
    expect(within(timeline).getByText('evidence.ci').getAttribute('href')).toBe('https://ci/1');
    expect(within(timeline).getByText('event.stalled')).toBeTruthy();
    // 委托单改动那条：字段名走翻译，不直接露出服务端的 key
    const contract = timeline.querySelectorAll('[data-update-kind="system"]')[1].textContent ?? '';
    expect(contract).toContain('v3');
    expect(contract).toContain('contract.fieldName.checks');
    expect(contract).toContain('contract.fieldName.key_results');
    expect(screen.getByText('Child')).toBeTruthy();
  });

  it('stalled goal shows the warning with unstall for the proposer; comment posts to the goal', async () => {
    respond({ '/team/v1/goals/g1': detail({ stalled: true, unchanged_reviews: 3 }) });
    api.post.mockResolvedValue({});
    renderAt('/team/s1/goals/g1');
    const banner = await screen.findByTestId('goal-stalled-banner');
    expect(banner.textContent).toContain('stalled.title');
    fireEvent.click(within(banner).getByRole('button', { name: 'action.unstall' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/unstall', undefined));
    fireEvent.change(screen.getByLabelText('timeline.comment'), { target: { value: 'try B' } });
    fireEvent.click(screen.getByRole('button', { name: 'timeline.send' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/comments', { content: 'try B' }));
  });

  it('planning goal shows the drafted plan and confirm for the proposer only', async () => {
    respond({ '/team/v1/goals/g1': detail({ status: 'planning', plan: '1. split work' }) });
    renderAt('/team/s1/goals/g1');
    expect((await screen.findByTestId('goal-plan')).textContent).toBe('1. split work');
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'action.confirmPlan' })).toHaveLength(2));
    cleanup();
    teamQueryClient.clear();
    respond({ '/team/v1/goals/g1': detail({ status: 'planning', plan: 'x', proposer_id: 'u9' }) });
    renderAt('/team/s1/goals/g1');
    await screen.findByTestId('goal-plan');
    expect(screen.queryByRole('button', { name: 'action.confirmPlan' })).toBeNull();
  });
});
